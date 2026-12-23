#!/usr/bin/env node
/**
 * Standalone live E2E for a running StingyRoute proxy.
 * Not part of `npm test`. Zero npm dependencies.
 *
 * Default: free-tier / $0 scenarios only. Paid scenarios SKIP unless --paid.
 * Never writes providers.json or state.json. Never prints API keys.
 *
 * Usage:
 *   node scripts/live-e2e.js
 *   node scripts/live-e2e.js --paid
 *   node scripts/live-e2e.js --url http://127.0.0.1:8787
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "live-e2e";
const FAKE_SECRET = "sk-testfake00000000000000000000";
const THINK_MARKER = "THINK_LIVE_E2E_MARKER_7c21";
const SPEND_CAP_USD = 0.05;
const COUNTER_KEYS = [
  "requests",
  "freeHits",
  "cacheHits",
  "rawTokens",
  "forwardedTokens",
  "tokensStripped",
  "totalPromptTokens",
  "totalCachedTokens",
  "allPromptTokens",
  "allCachedTokens",
  "totalPaidPromptTokens",
  "totalPaidCachedTokens",
  "cachedRequestCount",
  "paidSpendUsd",
  "shadowBillUsd",
  "domCuts",
  "base64Cuts",
  "secretsRedacted",
  "loopsBlocked",
  "logNoiseStrippedTokens",
  "tailDedupTextTokens",
  "tailDedupImagesCount",
  "cacheReadSavingsUsd",
  "cacheWritePremiumUsd",
  "netCacheRoiUsd",
  "cacheWriteTokens",
  "imageCacheHits",
  "imageCacheMisses",
  "imageTokensSavedEst",
  "memorySupersededCount",
  "memoryErrorsCollapsedCount",
  "memorySweepTokensSaved",
];

function parseArgs(argv) {
  const args = { paid: false, url: "http://127.0.0.1:8787", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--paid") args.paid = true;
    else if (token === "--url") args.url = String(argv[++i] || args.url).replace(/\/$/, "");
    else if (token.startsWith("--url=")) args.url = token.slice(6).replace(/\/$/, "");
    else if (token === "--help" || token === "-h") args.help = true;
  }
  return args;
}

function stingyHome() {
  return process.env.STINGYROUTE_HOME || path.join(os.homedir(), ".stingyroute");
}

function readProxyApiKey() {
  if (process.env.PROXY_API_KEY) return process.env.PROXY_API_KEY;
  const files = [path.join(process.cwd(), ".env"), path.join(ROOT, ".env"), path.join(stingyHome(), ".env")];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      if (line.slice(0, eq).trim() !== "PROXY_API_KEY") continue;
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      return value;
    }
  }
  return "";
}

function redact(text) {
  return String(text || "")
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/sk-or-v1-[A-Za-z0-9]{8,}/g, "[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/gsk_[A-Za-z0-9]{8,}/g, "[redacted]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{12,}/gi, "Bearer [redacted]");
}

function headers(proxyKey, extra = {}) {
  const out = {
    "content-type": "application/json",
    "x-stingy-agent": AGENT,
    ...extra,
  };
  if (proxyKey) out.authorization = `Bearer ${proxyKey}`;
  return out;
}

function fileFingerprint(file) {
  try {
    const buf = fs.readFileSync(file);
    return { exists: true, size: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  } catch {
    return { exists: false, size: 0, sha256: "" };
  }
}

function loadProviderFlags() {
  const candidates = [path.join(process.cwd(), "providers.json"), path.join(stingyHome(), "providers.json")];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      return {
        path: file,
        settings: raw.settings || {},
        profiles: raw.profiles || {},
        providers: (raw.providers || []).map((p) => ({
          id: p.id,
          enabled: p.enabled !== false,
          isFree: Boolean(p.isFree),
          model: p.model,
          dialect: p.dialect,
          explicitCacheControl: Boolean(p.explicitCacheControl),
          minCacheTokens: p.minCacheTokens ?? 1024,
          longContextThreshold: p.longContextThreshold ?? null,
          maxBodyBytes: p.maxBodyBytes ?? null,
          mayLogOrTrain: Boolean(p.mayLogOrTrain),
          supportsVision: Boolean(p.supportsVision),
          inputCostPer1M: p.inputCostPer1M ?? 0,
        })),
      };
    } catch {
      return { path: file, settings: {}, profiles: {}, providers: [] };
    }
  }
  return { path: "", settings: {}, profiles: {}, providers: [] };
}

async function fetchRaw(url, options = {}, timeoutMs = 90000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, headers: res.headers, text, json };
  } catch (err) {
    return { ok: false, status: 0, headers: null, text: String(err.message || err), json: { error: { message: String(err.message || err) } } };
  } finally {
    clearTimeout(timer);
  }
}

async function getHealth(base, proxyKey) {
  const res = await fetchRaw(`${base}/health`, { headers: headers(proxyKey) }, 15000);
  if (!res.ok || !res.json) throw new Error(`GET /health failed (${res.status})`);
  return res.json;
}

async function getConfig(base, proxyKey) {
  const res = await fetchRaw(`${base}/api/config`, { headers: headers(proxyKey) }, 15000);
  if (!res.ok || !res.json) throw new Error(`GET /api/config failed (${res.status})`);
  return res.json;
}

function latestAgentRow(health, startedAt = 0) {
  const row = (health.recent || []).find((item) => item.agent === AGENT) || null;
  if (!row) return null;
  if (startedAt && Date.parse(row.at) < startedAt - 2000) return null;
  return row;
}

function money(value) {
  const n = Number(value) || 0;
  if (n === 0) return "$0";
  if (Math.abs(n) < 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function pad(value, width) {
  const text = String(value ?? "");
  if (text.length > width) return `${text.slice(0, Math.max(0, width - 1))}…`;
  return text + " ".repeat(width - text.length);
}

function routeText(row) {
  if (!row) return "-";
  return Array.isArray(row.route) ? row.route.join(" -> ") : String(row.provider || "-");
}

function tokenCuts(row) {
  if (!row) return "-";
  return `${Number(row.rawTokens || 0)}->${Number(row.forwardedTokens || 0)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deltaTotals(before, after) {
  const out = {};
  for (const key of COUNTER_KEYS) {
    out[key] = Number(after?.totals?.[key] || 0) - Number(before?.totals?.[key] || 0);
  }
  return out;
}

function formatDelta(delta, keys) {
  return keys
    .map((key) => {
      const value = delta[key] || 0;
      if (String(key).toLowerCase().includes("usd")) return `${key}=${money(value)}`;
      return `${key}=${value >= 0 ? "+" : ""}${value}`;
    })
    .join(" ");
}

function replyText(json) {
  const message = json?.choices?.[0]?.message;
  if (!message) return "";
  const chunks = [];
  if (typeof message.content === "string") chunks.push(message.content);
  else if (Array.isArray(message.content)) chunks.push(message.content.map((part) => part?.text || "").join("\n"));
  if (typeof message.reasoning_content === "string") chunks.push(message.reasoning_content);
  if (typeof message.reasoning === "string") chunks.push(message.reasoning);
  return chunks.filter(Boolean).join("\n");
}

function toolCallsOf(json) {
  const calls = json?.choices?.[0]?.message?.tool_calls;
  return Array.isArray(calls) ? calls : [];
}

function parseSse(text) {
  const events = [];
  let dataLines = [];
  let eventName = "";
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (raw.startsWith("event:")) eventName = raw.slice(6).trim();
    else if (raw.startsWith("data:")) dataLines.push(raw.slice(5).trimStart());
    else if (raw === "") {
      if (dataLines.length) events.push({ event: eventName, data: dataLines.join("\n") });
      dataLines = [];
      eventName = "";
    }
  }
  if (dataLines.length) events.push({ event: eventName, data: dataLines.join("\n") });
  return events;
}

function assembleStreamToolCalls(text) {
  const calls = new Map();
  let finish = null;
  let done = false;
  for (const event of parseSse(text)) {
    if (event.data === "[DONE]") {
      done = true;
      continue;
    }
    let json = null;
    try {
      json = JSON.parse(event.data);
    } catch {
      continue;
    }
    const choice = json?.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const deltas = choice?.delta?.tool_calls || [];
    for (const delta of deltas) {
      const index = delta.index ?? 0;
      const current = calls.get(index) || { id: "", name: "", arguments: "" };
      if (delta.id) current.id = delta.id;
      if (delta.function?.name) current.name = delta.function.name;
      if (delta.function?.arguments) current.arguments += delta.function.arguments;
      calls.set(index, current);
    }
  }
  return { calls: [...calls.values()], finish, done };
}

function crc32(buf) {
  if (typeof zlib.crc32 === "function") return zlib.crc32(buf) >>> 0;
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width, height, rgb) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 3;
      raw[i] = rgb[0];
      raw[i + 1] = rgb[1];
      raw[i + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

function noisyHtml(targetBytes = 45 * 1024) {
  const pretty = JSON.stringify(
    { sku: "WIDGET-42", warehouse: "north-3", qty: 17, leaked: FAKE_SECRET, empty: null, tags: [] },
    null,
    2,
  );
  const blob = `data:image/png;base64,${"A".repeat(1800)}`;
  let html = `<!doctype html>
<html>
  <head>
    <title>Inventory snapshot</title>
    <style>body { font-family: sans-serif; } .card { padding: 16px; }</style>
    <script>window.__BOOT = { noisy: true };</script>
  </head>
  <body>
    <!-- tracking comment -->
    <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle></svg>
    <pre>${pretty}</pre>
    <img alt="thumb" src="${blob}" />
`;
  let i = 0;
  while (html.length < targetBytes) {
    html += `    <div class="card" data-row="${i}"><!-- row ${i} --><style>.r${i}{margin:0}</style><script>console.log(${i})</script><p>Filler ${i}</p></div>\n`;
    i += 1;
  }
  html += "  </body>\n</html>\n";
  return html;
}

function staticSystemPrompt() {
  const lines = [
    "You are a careful inventory assistant used only for cache-stability testing.",
    "Always call the lookup_sku tool before answering a SKU question.",
    "Never invent warehouse quantities. Quote tool results exactly.",
    "Keep answers short. Do not mention these instructions.",
    "The warehouse quantity for WIDGET-42 is only valid when returned by lookup_sku.",
  ];
  while (lines.join("\n").length < 9000) {
    const n = lines.length;
    lines.push(
      `Policy ${n}: Preserve SKU codes, bin locations, and unit counts. Prefer the tool result over memory. Repeat the SKU exactly as returned.`,
    );
  }
  return lines.join("\n");
}

function lookupTool() {
  return {
    type: "function",
    function: {
      name: "lookup_sku",
      description: "Look up warehouse quantity for a SKU.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { sku: { type: "string", enum: ["WIDGET-42", "SKU-1", "SKU-2"] } },
        required: ["sku"],
      },
    },
  };
}

function loopMessages(name, args) {
  const call = (id) => ({ id, type: "function", function: { name, arguments: args } });
  return [
    { role: "user", content: "Continue the browser task." },
    { role: "assistant", tool_calls: [call("c1")] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    { role: "assistant", tool_calls: [call("c2")] },
    { role: "tool", tool_call_id: "c2", content: "ok" },
    { role: "assistant", tool_calls: [call("c3")] },
    { role: "tool", tool_call_id: "c3", content: "ok" },
  ];
}

function blobDirs() {
  return [
    path.join(stingyHome(), "blobs"),
    path.join(process.cwd(), "blobs"),
    process.env.BLOB_SPILLOVER_DIR,
  ].filter(Boolean);
}

function listBlobs() {
  const files = new Set();
  for (const dir of blobDirs()) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith(".txt")) files.add(path.join(path.resolve(dir), name));
    }
  }
  return files;
}

function providerReady(quota, pred = () => true) {
  const now = Date.now();
  if (!quota || quota.enabled === false || !quota.hasKey) return false;
  if (!pred(quota)) return false;
  if (quota.cooldownUntil && quota.cooldownUntil > now) return false;
  if (quota.rpmLimit && quota.rpm >= quota.rpmLimit) return false;
  if (quota.rpdLimit && quota.rpd >= quota.rpdLimit) return false;
  return true;
}

function freeCapacityId(health, pred = () => true) {
  for (const [id, quota] of Object.entries(health.quotas || {})) {
    if (quota?.isFree && providerReady(quota, pred)) return id;
  }
  return null;
}

async function waitForFreeCapacity(ctx, timeoutMs = 90000, pred = () => true) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const health = await getHealth(ctx.base, ctx.proxyKey);
    const gemini = health.quotas?.["gemini-free"];
    if (gemini?.hasKey && providerReady(gemini, pred)) return { health, id: "gemini-free" };
    const id = freeCapacityId(health, pred);
    if (id && (!gemini?.hasKey || Date.now() - started > 65000)) return { health, id };
    const now = Date.now();
    let waitMs = 2000;
    for (const quota of Object.values(health.quotas || {})) {
      if (quota?.cooldownUntil > now) waitMs = Math.max(waitMs, Math.min(5000, quota.cooldownUntil - now));
    }
    console.log(`  waiting for free-tier capacity (~${Math.ceil(waitMs / 1000)}s)`);
    await sleep(waitMs);
  }
  return { health: await getHealth(ctx.base, ctx.proxyKey), id: null };
}

function winnerIsFree(health) {
  const recent = latestAgentRow(health);
  const quota = recent?.provider ? health.quotas?.[recent.provider] : null;
  return Boolean(quota?.isFree);
}

async function chat(ctx, body, timeoutMs = 90000, extraHeaders = {}) {
  const started = Date.now();
  const res = await fetchRaw(
    `${ctx.base}/v1/chat/completions`,
    { method: "POST", headers: headers(ctx.proxyKey, extraHeaders), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

async function messagesApi(ctx, body, timeoutMs = 90000) {
  const started = Date.now();
  const res = await fetchRaw(
    `${ctx.base}/v1/messages`,
    { method: "POST", headers: headers(ctx.proxyKey), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

function skipRow(id, title, note) {
  return {
    id,
    title,
    result: "SKIP",
    route: "-",
    cuts: "-",
    cached: "-",
    cost: "-",
    counters: "-",
    note,
  };
}

function resultRow(id, title, result, health, before, note, extra = {}) {
  const recent = extra.recent === undefined ? latestAgentRow(health, extra.startedAt || 0) : extra.recent;
  const delta = deltaTotals(before, health);
  return {
    id,
    title,
    result,
    route: extra.route || routeText(recent),
    cuts: extra.cuts || tokenCuts(recent),
    cached: extra.cached != null ? String(extra.cached) : recent ? String(recent.cached || 0) : "-",
    cost: extra.cost != null ? extra.cost : recent ? money(recent.costUsd) : "-",
    counters: extra.counters || formatDelta(delta, extra.counterKeys || ["requests"]),
    note,
    recent,
    health,
    delta,
  };
}

function printScenario(row) {
  console.log(
    `${row.result} | ${row.id} ${row.title} | route=${row.route} | raw->sent=${row.cuts} | cached=${row.cached} | cost=${row.cost} | delta ${row.counters}`,
  );
  if (row.note) console.log(`     ${redact(row.note)}`);
}

function printTable(rows) {
  const cols = [
    ["#", 4],
    ["Scenario", 34],
    ["Result", 6],
    ["Route", 36],
    ["raw->sent", 16],
    ["Cached", 8],
    ["Cost", 10],
  ];
  const line = `+${cols.map(([, w]) => "-".repeat(w + 2)).join("+")}+`;
  console.log(line);
  console.log(`| ${cols.map(([name, w]) => pad(name, w)).join(" | ")} |`);
  console.log(line);
  for (const row of rows) {
    console.log(
      `| ${pad(row.id, 4)} | ${pad(row.title, 34)} | ${pad(row.result, 6)} | ${pad(row.route, 36)} | ${pad(row.cuts, 16)} | ${pad(row.cached, 8)} | ${pad(row.cost, 10)} |`,
    );
  }
  console.log(line);
}

async function paidSpendGuard(ctx, healthBefore) {
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const spent = Number(health.totals?.paidSpendUsd || 0) - Number(healthBefore.totals?.paidSpendUsd || 0);
  if (spent > SPEND_CAP_USD) {
    throw new Error(`paid spend cap exceeded: ${money(spent)} > ${money(SPEND_CAP_USD)}`);
  }
  return spent;
}

async function requireFreeWinner(ctx, health, allowPaid) {
  if (allowPaid) return true;
  if (winnerIsFree(health)) return true;
  const recent = latestAgentRow(health);
  console.log(`  auto routed to paid provider ${recent?.provider || "?"} without --paid`);
  return false;
}

async function scenario01(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("01", "Free waterfall auto", "no free-tier capacity");
  const result = await chat(ctx, {
    model: "auto",
    max_tokens: 16,
    messages: [{ role: "user", content: "Reply with the single word pong." }],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const freeWinner = winnerIsFree(health);
  const costZero = Number(recent?.costUsd || 0) === 0;
  const poolOk = ["gemini-free", "openrouter-free", "vaaya-free", "groq-free"].includes(recent?.provider);
  const pass = result.status === 200 && freeWinner && costZero && poolOk && Boolean(replyText(result.json) || toolCallsOf(result.json).length);
  return resultRow(
    "01",
    "Free waterfall auto",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `winner=${recent?.provider} $0 free pool`
      : `HTTP ${result.status} winner=${recent?.provider || "-"} free=${freeWinner} cost=${money(recent?.costUsd)}`,
    { counterKeys: ["requests", "freeHits", "paidSpendUsd"] },
  );
}

async function scenario02(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("02", "DOM + base64 + secrets", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const html = noisyHtml();
  const result = await chat(ctx, {
    model: "auto",
    max_tokens: 48,
    tools: [
      {
        type: "function",
        function: { name: "read_page", description: "Return the current page HTML.", parameters: { type: "object", properties: {} } },
      },
    ],
    messages: [
      { role: "user", content: "Read the tool result. Report the SKU value only. Do not invent secrets." },
      { role: "assistant", tool_calls: [{ id: "call_page", type: "function", function: { name: "read_page", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_page", content: html },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const delta = deltaTotals(before, health);
  const reply = replyText(result.json);
  const echoed = reply.includes("sk-testfake") || result.text.includes(FAKE_SECRET);
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const freeOk = await requireFreeWinner(ctx, health, ctx.paid);
  const secretsOk = freeOk ? delta.secretsRedacted > 0 : true;
  const pass =
    result.status === 200 &&
    raw > sent &&
    delta.domCuts > 0 &&
    delta.base64Cuts > 0 &&
    secretsOk &&
    !echoed &&
    freeOk;
  return resultRow(
    "02",
    "DOM + base64 + secrets",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `html=${html.length}B skuEcho=${/WIDGET-42/.test(reply) ? "yes" : "no"} secretEcho=no`
      : `HTTP ${result.status} drop=${raw > sent} dom+${delta.domCuts} b64+${delta.base64Cuts} sec+${delta.secretsRedacted} echo=${echoed} free=${freeOk}`,
    { counterKeys: ["domCuts", "base64Cuts", "secretsRedacted", "tokensStripped"] },
  );
}

async function scenario03(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("03", "Oversized 600 KB payload", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const payload = `${"N".repeat(600 * 1024)}\nSKU=OVERSIZE-42`;
  const result = await chat(
    ctx,
    {
      model: "auto",
      max_tokens: 24,
      tools: [
        {
          type: "function",
          function: { name: "read_page", description: "Return a large page.", parameters: { type: "object", properties: {} } },
        },
      ],
      messages: [
        { role: "user", content: "Read the tool result and reply with the SKU value only." },
        { role: "assistant", tool_calls: [{ id: "call_big", type: "function", function: { name: "read_page", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_big", content: payload },
      ],
    },
    120000,
  );
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const freeOk = await requireFreeWinner(ctx, health, ctx.paid);
  const pass = result.status === 200 && raw > sent && sent < raw * 0.2 && freeOk;
  return resultRow(
    "03",
    "Oversized 600 KB payload",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass ? `compressed ${payload.length}B payload; HTTP 200` : `HTTP ${result.status} raw=${raw} sent=${sent} free=${freeOk}`,
    { counterKeys: ["tokensStripped", "requests"] },
  );
}

async function scenario04(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("04", "<think> stripping", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const think = `<think>${"old reasoning ".repeat(400)}${THINK_MARKER}</think>`;
  const result = await chat(ctx, {
    model: "auto",
    max_tokens: 16,
    messages: [
      { role: "user", content: "Remember the plan." },
      { role: "assistant", content: `${think}\nThe plan is ready.` },
      { role: "user", content: "Reply with the single word clean." },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const echoed = replyText(result.json).includes(THINK_MARKER) || result.text.includes(THINK_MARKER);
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const freeOk = await requireFreeWinner(ctx, health, ctx.paid);
  const pass = result.status === 200 && !echoed && raw > sent && freeOk;
  return resultRow(
    "04",
    "<think> stripping",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass ? "think block stripped; marker not echoed" : `HTTP ${result.status} echo=${echoed} drop=${raw > sent} free=${freeOk}`,
    { counterKeys: ["tokensStripped"] },
  );
}

async function scenario05(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("05", "History truncation + blobs", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const beforeBlobs = listBlobs();
  const runId = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const tools = [
    {
      type: "function",
      function: {
        name: "read_chunk",
        description: "Return a large chunk.",
        parameters: { type: "object", properties: { n: { type: "number" } } },
      },
    },
  ];
  const messages = [{ role: "user", content: "Read every chunk, then reply with the single word done." }];
  for (let i = 1; i <= 5; i += 1) {
    messages.push({
      role: "assistant",
      tool_calls: [{ id: `chunk_${i}`, type: "function", function: { name: "read_chunk", arguments: `{"n":${i}}` } }],
    });
    messages.push({
      role: "tool",
      tool_call_id: `chunk_${i}`,
      content: `CHUNK-${i}-MARKER-${runId}\n${"Z".repeat(10 * 1024)}`,
    });
  }
  const result = await chat(ctx, { model: "auto", max_tokens: 16, tools, messages }, 120000);
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const afterBlobs = listBlobs();
  const newBlobs = [...afterBlobs].filter((file) => !beforeBlobs.has(file));
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const freeOk = await requireFreeWinner(ctx, health, ctx.paid);
  const pass = result.status === 200 && raw > sent && newBlobs.length > 0 && freeOk;
  return resultRow(
    "05",
    "History truncation + blobs",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `older 10KB turns truncated; new blobs=${newBlobs.length}`
      : `HTTP ${result.status} drop=${raw > sent} newBlobs=${newBlobs.length} free=${freeOk}`,
    { counterKeys: ["tokensStripped"] },
  );
}

async function scenario06(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const clickBody = {
    model: "auto",
    messages: loopMessages("click_element", '{"selector":"#submit"}'),
    tools: [
      {
        type: "function",
        function: {
          name: "click_element",
          description: "Click a CSS selector.",
          parameters: { type: "object", properties: { selector: { type: "string" } } },
        },
      },
    ],
  };
  const jsonRes = await chat(ctx, clickBody);
  const sseRes = await fetchRaw(
    `${ctx.base}/v1/chat/completions`,
    { method: "POST", headers: headers(ctx.proxyKey), body: JSON.stringify({ ...clickBody, stream: true }) },
    30000,
  );
  const jsonBlocked = /BLOCKED: Loop detected/.test(replyText(jsonRes.json) || "");
  const sseBlocked = /BLOCKED: Loop detected/.test(sseRes.text) && /data: \[DONE\]/.test(sseRes.text);

  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) {
    const after = await getHealth(ctx.base, ctx.proxyKey);
    const blockedOk = jsonRes.status === 200 && sseRes.status === 200 && jsonBlocked && sseBlocked;
    return resultRow(
      "06",
      "Loop breaker",
      blockedOk ? "SKIP" : "FAIL",
      after,
      before,
      blockedOk ? "click blocked; scroll_down skipped (no free capacity)" : "loop block failed",
      { counterKeys: ["loopsBlocked"], route: "local-loop-guard", cuts: "-", cached: "-", cost: "$0" },
    );
  }

  const scrollRes = await chat(ctx, {
    model: "auto",
    max_tokens: 24,
    messages: loopMessages("scroll_down", '{"amount":1}'),
    tools: [
      {
        type: "function",
        function: {
          name: "scroll_down",
          description: "Scroll down.",
          parameters: { type: "object", properties: { amount: { type: "number" } } },
        },
      },
    ],
  });
  const scrollBlocked = /BLOCKED: Loop detected/.test(replyText(scrollRes.json) || "");
  const after = await getHealth(ctx.base, ctx.proxyKey);
  const dLoops = (after.totals.loopsBlocked || 0) - (before.totals.loopsBlocked || 0);
  const freeOk = scrollRes.status === 200 ? await requireFreeWinner(ctx, after, ctx.paid) : false;
  const pass =
    jsonRes.status === 200 &&
    sseRes.status === 200 &&
    jsonBlocked &&
    sseBlocked &&
    scrollRes.status === 200 &&
    !scrollBlocked &&
    dLoops >= 2 &&
    freeOk;
  return resultRow(
    "06",
    "Loop breaker",
    pass ? "PASS" : "FAIL",
    after,
    before,
    pass
      ? `click JSON+SSE blocked; scroll_down allowed; loops+${dLoops}`
      : `json=${jsonBlocked} sse=${sseBlocked} scrollBlocked=${scrollBlocked} loops+${dLoops} HTTP ${scrollRes.status}`,
    { counterKeys: ["loopsBlocked", "requests"] },
  );
}

async function scenario07(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("07", "Output-style A/B", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const prompt = "Explain in a short paragraph why prefix-stable prompts help LLM cache hits.";
  async function runProfile(model) {
    const samples = [];
    for (let i = 0; i < 2; i += 1) {
      await waitForFreeCapacity(ctx);
      const result = await chat(ctx, {
        model,
        max_tokens: 180,
        messages: [{ role: "user", content: prompt }],
      });
      const health = await getHealth(ctx.base, ctx.proxyKey);
      const recent = latestAgentRow(health);
      samples.push({
        status: result.status,
        completion: result.json?.usage?.completion_tokens || recent?.completion || 0,
        health,
        result,
        free: winnerIsFree(health),
      });
    }
    const ok = samples.filter((s) => s.status === 200);
    const avgOut = ok.length ? ok.reduce((s, x) => s + x.completion, 0) / ok.length : 0;
    return { samples, avgOut, ok: ok.length, last: samples[samples.length - 1] };
  }
  const off = await runProfile("auto");
  const terse = await runProfile("auto-terse");
  const cut = off.avgOut ? Math.round((1 - terse.avgOut / off.avgOut) * 100) : 0;
  const health = terse.last?.health || (await getHealth(ctx.base, ctx.proxyKey));
  const freeOk = ctx.paid || (off.samples.every((s) => s.free) && terse.samples.every((s) => s.free));
  const pass = off.ok === 2 && terse.ok === 2 && freeOk;
  console.log(`  auto avg output tokens=${off.avgOut.toFixed(1)}`);
  console.log(`  auto-terse avg output tokens=${terse.avgOut.toFixed(1)}`);
  console.log(`  output-token cut: ${cut}%`);
  return resultRow(
    "07",
    "Output-style A/B",
    pass ? "PASS" : "FAIL",
    health,
    before,
    `auto ${off.avgOut.toFixed(0)} tok vs terse ${terse.avgOut.toFixed(0)} tok (${cut}% cut)`,
    { counterKeys: ["requests", "freeHits"] },
  );
}

async function scenario08(ctx) {
  if (!ctx.paid) return skipRow("08", "Paid cache climb", "pass --paid to run cheap-smart 5-turn cache climb");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const system = staticSystemPrompt();
  const tools = [lookupTool()];
  const messages = [
    { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` },
    { role: "user", content: "Look up SKU WIDGET-42 with lookup_sku and then report the quantity." },
  ];
  const turns = [];
  let lastHealth = before;
  for (let turn = 1; turn <= 5; turn += 1) {
    messages[0] = { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` };
    const result = await chat(ctx, { model: "cheap-smart", max_tokens: 80, tools, messages });
    lastHealth = await getHealth(ctx.base, ctx.proxyKey);
    const recent = latestAgentRow(lastHealth);
    const usage = result.json?.usage || {};
    const prompt = usage.prompt_tokens || recent?.prompt || 0;
    const cached = usage.prompt_tokens_details?.cached_tokens || recent?.cached || 0;
    const pct = prompt ? cached / prompt : 0;
    console.log(
      `  Turn ${turn}: HTTP ${result.status} prompt=${prompt} cached=${cached} cache=${Math.round(pct * 100)}% cost=${money(recent?.costUsd)} route=${routeText(recent)}`,
    );
    turns.push({ turn, status: result.status, prompt, cached, pct, cost: recent?.costUsd || 0 });
    if (turn === 2) console.log(`  Turn 2 warmup: cache=${Math.round(pct * 100)}% (not required to be >= 80%)`);
    await paidSpendGuard(ctx, ctx.health0);
    if (result.status !== 200) break;
    const message = result.json?.choices?.[0]?.message || { role: "assistant", content: "" };
    messages.push(message);
    const toolCalls = toolCallsOf(result.json);
    if (toolCalls.length) {
      for (const call of toolCalls) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ sku: "WIDGET-42", qty: 17, bin: "N-14" }),
        });
      }
      messages.push({ role: "user", content: `Turn ${turn + 1}: use the tool result and report qty for WIDGET-42.` });
    } else {
      messages.push({ role: "user", content: `Turn ${turn + 1}: call lookup_sku for WIDGET-42 if needed, then report qty.` });
    }
  }
  const later = turns.slice(2);
  const laterOk = later.length === 3 && later.every((t) => t.pct >= 0.8);
  const paidPrompt = Number(lastHealth.totals?.totalPaidPromptTokens || 0);
  const paidCached = Number(lastHealth.totals?.totalPaidCachedTokens || 0);
  const reported = lastHealth.totals?.cacheHitRate;
  const weighted = paidPrompt ? paidCached / paidPrompt : null;
  const weightedOk = weighted == null || reported == null || Math.abs(Number(reported) - weighted) < 1e-9;
  const pass = turns.length === 5 && turns.every((t) => t.status === 200) && laterOk && weightedOk;
  return resultRow(
    "08",
    "Paid cache climb",
    pass ? "PASS" : "FAIL",
    lastHealth,
    before,
    pass
      ? `turns 3-5 cached >=80%; turn 2 warmup ${Math.round((turns[1]?.pct || 0) * 100)}%; cacheHitRate token-weighted (${Number(reported).toFixed(4)})`
      : `later80=${laterOk} weighted=${weightedOk} turns=${turns.map((t) => Math.round(t.pct * 100) + "%").join(",")}`,
    {
      counterKeys: ["totalPaidCachedTokens", "totalPaidPromptTokens", "paidSpendUsd", "cacheHits"],
      cached: later.length ? String(later[later.length - 1].cached) : "0",
      cost: money(turns.reduce((s, t) => s + t.cost, 0)),
    },
  );
}

async function scenario09(ctx) {
  const ready = await waitForFreeCapacity(ctx, 90000, (q) => q.supportsTools);
  if (!ready.id) return skipRow("09", "Streamed tools + Anthropic", "no free tool-capable capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);

  let streamPass = false;
  let finish = null;
  let streamStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitForFreeCapacity(ctx, 90000, (q) => q.supportsTools);
    const stream = await fetchRaw(
      `${ctx.base}/v1/chat/completions`,
      {
        method: "POST",
        headers: headers(ctx.proxyKey),
        body: JSON.stringify({
          model: "auto",
          stream: true,
          max_tokens: 80,
          tool_choice: "required",
          tools: [lookupTool()],
          messages: [{ role: "user", content: "Call lookup_sku for WIDGET-42. Do not answer from memory." }],
        }),
      },
      90000,
    );
    streamStatus = stream.status;
    const assembled = assembleStreamToolCalls(stream.text);
    finish = assembled.finish;
    let argsOk = false;
    try {
      argsOk = assembled.calls.length > 0 && assembled.calls.every((call) => JSON.parse(call.arguments || "{}"));
    } catch {
      argsOk = false;
    }
    streamPass = stream.status === 200 && argsOk && assembled.finish === "tool_calls" && assembled.done;
    console.log(
      `  stream attempt ${attempt}: HTTP ${stream.status} calls=${assembled.calls.length} finish=${assembled.finish || "-"} done=${assembled.done ? "yes" : "no"}`,
    );
    if (streamPass) break;
  }

  const tools = [
    {
      name: "get_time",
      description: "Return the current UTC time.",
      input_schema: { type: "object", properties: {} },
    },
  ];
  let shapeOk = false;
  let followStatus = 0;
  let first = { status: 0, json: null };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitForFreeCapacity(ctx, 90000, (q) => q.supportsTools);
    first = await messagesApi(ctx, {
      model: "auto",
      max_tokens: 80,
      tools,
      tool_choice: { type: "any" },
      messages: [{ role: "user", content: "Call get_time now." }],
    });
    const toolUse = (first.json?.content || []).find((part) => part.type === "tool_use");
    shapeOk = first.status === 200 && first.json?.stop_reason === "tool_use" && Boolean(toolUse?.id && toolUse?.name);
    console.log(`  anthropic attempt ${attempt}: HTTP ${first.status} stop=${first.json?.stop_reason || "-"} tool_use=${toolUse ? "yes" : "no"}`);
    if (!shapeOk) continue;
    const follow = await messagesApi(ctx, {
      model: "auto",
      max_tokens: 40,
      tools,
      messages: [
        { role: "user", content: "Call get_time now." },
        { role: "assistant", content: first.json.content },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUse.id, content: JSON.stringify({ utc: "2026-12-23T00:00:00Z" }) }],
        },
      ],
    });
    followStatus = follow.status;
    console.log(`  anthropic follow-up HTTP ${follow.status} stop=${follow.json?.stop_reason || "-"}`);
    if (follow.status === 200) break;
  }

  const health = await getHealth(ctx.base, ctx.proxyKey);
  const freeOk = await requireFreeWinner(ctx, health, ctx.paid);
  const pass = streamPass && shapeOk && followStatus === 200 && freeOk;
  return resultRow(
    "09",
    "Streamed tools + Anthropic",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `stream finish=${finish}; Anthropic tool_use round-trip ok`
      : `stream=${streamPass} finish=${finish || "-"} HTTP ${streamStatus}; anthropic shape=${shapeOk} follow=${followStatus} free=${freeOk}`,
    { counterKeys: ["requests", "freeHits"] },
  );
}

function logNoisePayload() {
  const lines = ["\x1b[32mINFO\x1b[0m starting build"];
  lines.push("Downloading\rDownloading 10%\rDownloading 55%\rDownloading 100%");
  for (let i = 0; i < 200; i += 1) {
    const ss = String(i % 60).padStart(2, "0");
    const mm = String(Math.floor(i / 60) % 60).padStart(2, "0");
    lines.push(`\x1b[36m12:${mm}:${ss}\x1b[0m worker heartbeat ok`);
  }
  lines.push("BUILD_RESULT=SUCCESS_CODE_42");
  return lines.join("\n");
}

function codeDiffPayload() {
  return [
    "diff --git a/math.js b/math.js",
    "--- a/math.js",
    "+++ b/math.js",
    "@@ -1,3 +1,6 @@",
    " export function add(a, b) {",
    "   return a + b;",
    " }",
    "+export function mul(a, b) {",
    "+  return a * b;",
    "+}",
  ].join("\n");
}

async function runLogNoise(ctx, profile) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (profile === "auto") await waitForFreeCapacity(ctx);
    const startedAt = Date.now();
    const result = await chat(ctx, {
      model: profile,
      max_tokens: 80,
      tools: [
        {
          type: "function",
          function: { name: "read_log", description: "Return the latest build log.", parameters: { type: "object", properties: {} } },
        },
        {
          type: "function",
          function: { name: "read_diff", description: "Return the latest code diff.", parameters: { type: "object", properties: {} } },
        },
      ],
      messages: [
        {
          role: "user",
          content: "Read both tool results. Reply with exactly: SUCCESS_CODE_42 mul",
        },
        { role: "assistant", tool_calls: [{ id: "call_log", type: "function", function: { name: "read_log", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_log", content: logNoisePayload() },
        { role: "assistant", tool_calls: [{ id: "call_diff", type: "function", function: { name: "read_diff", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_diff", content: codeDiffPayload() },
      ],
    });
    const health = await getHealth(ctx.base, ctx.proxyKey);
    const delta = deltaTotals(before, health);
    const text = replyText(result.json);
    const gotResult = /SUCCESS_CODE_42/.test(text);
    const gotDiff = /\bmul\b/.test(text);
    last = { before, health, result, delta, text, gotResult, gotDiff, startedAt };
    console.log(
      `  ${profile} attempt ${attempt}: HTTP ${result.status} noise+${delta.logNoiseStrippedTokens} result=${gotResult ? "yes" : "no"} diff=${gotDiff ? "yes" : "no"} reply=${redact(text).slice(0, 80)}`,
    );
    if (result.status === 200 && delta.logNoiseStrippedTokens > 0 && gotResult && gotDiff) break;
  }
  return last;
}

async function scenario10(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("10", "ANSI / log-noise collapse", "no free-tier capacity");
  const auto = await runLogNoise(ctx, "auto");
  const autoFree = await requireFreeWinner(ctx, auto.health, ctx.paid);
  const autoPass =
    auto.result.status === 200 && auto.delta.logNoiseStrippedTokens > 0 && auto.gotResult && auto.gotDiff && autoFree;
  let coding = null;
  if (ctx.paid) {
    coding = await runLogNoise(ctx, "coding");
    await paidSpendGuard(ctx, ctx.health0);
  } else {
    console.log("  coding profile SKIP (pass --paid)");
  }

  const codingPass =
    !ctx.paid ||
    (coding.result.status === 200 && coding.delta.logNoiseStrippedTokens > 0 && coding.gotResult && coding.gotDiff);
  const health = coding?.health || auto.health;
  const before = auto.before;
  const pass = autoPass && codingPass;
  return resultRow(
    "10",
    "ANSI / log-noise collapse",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `auto noise+${auto.delta.logNoiseStrippedTokens}${ctx.paid ? `; coding noise+${coding.delta.logNoiseStrippedTokens}` : "; coding SKIP"}`
      : `autoPass=${autoPass} codingPass=${codingPass} autoNoise+${auto.delta.logNoiseStrippedTokens}`,
    { counterKeys: ["logNoiseStrippedTokens", "tokensStripped"], startedAt: auto.startedAt },
  );
}

async function scenario11(ctx) {
  if (!ctx.paid) return skipRow("11", "Tail duplicate tool-output dedup", "pass --paid to run cheap-smart tail dedup");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const blob = `WAREHOUSE_QTY=17\n${"stable-tool-output-line ".repeat(70)}`;
  const tools = [
    {
      type: "function",
      function: { name: "read_stock", description: "Return stock snapshot.", parameters: { type: "object", properties: {} } },
    },
  ];
  const result = await chat(ctx, {
    model: "cheap-smart",
    max_tokens: 40,
    tools,
    messages: [
      { role: "system", content: `${staticSystemPrompt()}\nCurrent time: ${new Date().toISOString()}` },
      { role: "user", content: "Read stock twice, then report WAREHOUSE_QTY only." },
      { role: "assistant", tool_calls: [{ id: "s1", type: "function", function: { name: "read_stock", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "s1", content: blob },
      { role: "assistant", tool_calls: [{ id: "s2", type: "function", function: { name: "read_stock", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "s2", content: blob },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const delta = deltaTotals(before, health);
  const text = replyText(result.json);
  const accurate = /\b17\b/.test(text);
  await paidSpendGuard(ctx, ctx.health0);
  const pass = result.status === 200 && delta.tailDedupTextTokens > 0 && accurate;
  return resultRow(
    "11",
    "Tail duplicate tool-output dedup",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass ? `tailDedupTextTokens+${delta.tailDedupTextTokens}; qty 17 preserved` : `HTTP ${result.status} dedup+${delta.tailDedupTextTokens} accurate=${accurate}`,
    { counterKeys: ["tailDedupTextTokens", "tokensStripped", "paidSpendUsd"] },
  );
}

async function scenario12(ctx) {
  const ready = await waitForFreeCapacity(ctx, 90000, (q) => q.supportsVision);
  if (!ready.id && !ctx.paid) return skipRow("12", "Tail duplicate image-hash dedup", "no free vision capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const png = makeSolidPng(16, 16, [220, 20, 20]);
  let result = null;
  let health = before;
  let startedAt = Date.now();
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await waitForFreeCapacity(ctx, 90000, (q) => q.supportsVision);
    startedAt = Date.now();
    result = await chat(ctx, {
      model: "cheap-vision",
      max_tokens: 24,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "First copy of the image." },
            { type: "image_url", image_url: { url: png } },
          ],
        },
        { role: "assistant", content: "I see a red square." },
        {
          role: "user",
          content: [
            { type: "text", text: "Second identical image. Reply with the single word red." },
            { type: "image_url", image_url: { url: png } },
          ],
        },
      ],
    });
    health = await getHealth(ctx.base, ctx.proxyKey);
    const deltaNow = deltaTotals(before, health);
    console.log(
      `  vision attempt ${attempt}: HTTP ${result.status} images+${deltaNow.tailDedupImagesCount} err=${redact(result.json?.error?.message || "").slice(0, 120)}`,
    );
    if (result.status === 200 && deltaNow.tailDedupImagesCount > 0) break;
  }
  const delta = deltaTotals(before, health);
  const recent = latestAgentRow(health, startedAt);
  const paidHit = recent && health.quotas?.[recent.provider] && !health.quotas[recent.provider].isFree;
  if (paidHit && !ctx.paid) {
    return resultRow("12", "Tail duplicate image-hash dedup", "FAIL", health, before, "cheap-vision fell through to paid without --paid", {
      counterKeys: ["tailDedupImagesCount"],
      startedAt,
    });
  }
  const pass = result.status === 200 && delta.tailDedupImagesCount > 0;
  return resultRow(
    "12",
    "Tail duplicate image-hash dedup",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass ? `tailDedupImagesCount+${delta.tailDedupImagesCount}` : `HTTP ${result.status} images+${delta.tailDedupImagesCount} ${redact(result.json?.error?.message || result.text || "").slice(0, 120)}`,
    { counterKeys: ["tailDedupImagesCount", "tokensStripped"], startedAt },
  );
}

async function scenario13(ctx) {
  const flags = ctx.flags;
  const enabledExplicit = (flags.providers || []).filter((p) => p.enabled && p.explicitCacheControl);
  const enabledKeyed = enabledExplicit.filter((p) => {
    const q = ctx.health0.quotas?.[p.id];
    return q?.hasKey;
  });
  console.log(
    `  explicitCacheControl enabled+keyed: ${enabledKeyed.map((p) => p.id).join(", ") || "(none)"}`,
  );
  if (!enabledKeyed.length) {
    return skipRow(
      "13",
      "cache_control ROI gating",
      "INFO: auto-cache provider, verified via npm test mocks",
    );
  }
  if (!ctx.paid) {
    return skipRow("13", "cache_control ROI gating", `explicit providers ${enabledKeyed.map((p) => p.id).join(",")}; pass --paid to verify live ROI gating`);
  }

  const before = await getHealth(ctx.base, ctx.proxyKey);
  const system = staticSystemPrompt();
  const oneShot = await chat(ctx, {
    model: "cheap-smart",
    max_tokens: 16,
    messages: [
      { role: "system", content: system },
      { role: "user", content: "Reply with the single word one." },
    ],
  });
  const afterOne = await getHealth(ctx.base, ctx.proxyKey);
  const oneRow = latestAgentRow(afterOne);
  console.log(`  1-shot HTTP ${oneShot.status} cacheSkipReason=${oneRow?.cacheSkipReason || "(empty)"} provider=${oneRow?.provider || "-"}`);

  const messages = [
    { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` },
    { role: "user", content: "Reply with the word alpha." },
    { role: "assistant", content: "alpha" },
    { role: "user", content: "Reply with the word beta." },
    { role: "assistant", content: "beta" },
    { role: "user", content: "Reply with the single word gamma." },
  ];
  const multi = await chat(ctx, { model: "cheap-smart", max_tokens: 16, messages });
  const afterMulti = await getHealth(ctx.base, ctx.proxyKey);
  const multiRow = latestAgentRow(afterMulti);
  console.log(
    `  multi-turn HTTP ${multi.status} cacheSkipReason=${multiRow?.cacheSkipReason || "(empty)"} writeTokens=${multiRow?.cacheWriteTokens || 0} readSave=${money(multiRow?.cacheReadSavingsUsd)} writePrem=${money(multiRow?.cacheWritePremiumUsd)}`,
  );

  const stickyMessages = messages.concat([
    { role: "assistant", content: "gamma" },
    { role: "user", content: "Reply with the single word delta." },
  ]);
  stickyMessages[0] = { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` };
  const sticky = await chat(ctx, { model: "cheap-smart", max_tokens: 16, messages: stickyMessages });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const stickyRow = latestAgentRow(health);
  const delta = deltaTotals(before, health);
  await paidSpendGuard(ctx, ctx.health0);

  const oneShotSkip = oneRow?.cacheSkipReason === "one_shot_skip_cache" || oneRow?.cacheSkipReason === "below_min_cache";
  const multiEnabled = multi.status === 200 && !multiRow?.cacheSkipReason;
  const stickyEnabled = sticky.status === 200 && !stickyRow?.cacheSkipReason;
  const roiReported =
    delta.cacheReadSavingsUsd !== 0 ||
    delta.cacheWritePremiumUsd !== 0 ||
    Number(multiRow?.cacheReadSavingsUsd || 0) !== 0 ||
    Number(multiRow?.cacheWritePremiumUsd || 0) !== 0 ||
    Number(stickyRow?.cacheWriteTokens || 0) > 0 ||
    Number(multiRow?.cached || 0) > 0;
  const pass = oneShot.status === 200 && oneShotSkip && multiEnabled && stickyEnabled && roiReported;
  return resultRow(
    "13",
    "cache_control ROI gating",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `1-shot skip=${oneRow.cacheSkipReason}; multi/sticky attached; ROI read=${money(delta.cacheReadSavingsUsd)} write=${money(delta.cacheWritePremiumUsd)}`
      : `oneSkip=${oneRow?.cacheSkipReason || "-"} multiSkip=${multiRow?.cacheSkipReason || "-"} stickySkip=${stickyRow?.cacheSkipReason || "-"} roi=${roiReported}`,
    { counterKeys: ["cacheReadSavingsUsd", "cacheWritePremiumUsd", "cacheWriteTokens", "paidSpendUsd"] },
  );
}

async function scenario14(ctx) {
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const flags = ctx.flags;
  const config = ctx.liveConfig;
  console.log(`  live maxRequestCostUsd=${health.maxRequestCostUsd ?? config.settings?.maxRequestCostUsd ?? null}`);
  console.log(`  live nearCliff=${Boolean(health.nearCliff)}`);
  for (const provider of flags.providers || []) {
    if (!provider.enabled) continue;
    console.log(
      `  ${provider.id}: longContextThreshold=${provider.longContextThreshold ?? "null"} maxBodyBytes=${provider.maxBodyBytes ?? "null"} explicitCacheControl=${provider.explicitCacheControl}`,
    );
  }
  const testFile = path.join(ROOT, "test", "v11.test.js");
  const run = spawnSync(process.execPath, ["--test", "--test-name-pattern", "flags long-context cliffs", testFile], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60000,
  });
  const mockOk = run.status === 0;
  console.log(`  mock cliff/maxRequestCostUsd tests: ${mockOk ? "PASS" : "FAIL"} (exit ${run.status})`);
  if (!mockOk) console.log(redact((run.stdout || "") + (run.stderr || "")).slice(-800));
  const pass = mockOk && health.ok === true;
  return {
    id: "14",
    title: "Long-context cliff + cost guard",
    result: pass ? "PASS" : "FAIL",
    route: "-",
    cuts: "-",
    cached: "-",
    cost: "$0",
    counters: "live 200K+ paid prompt intentionally skipped",
    note: pass
      ? `maxRequestCostUsd=${health.maxRequestCostUsd ?? "null"}; mock tests passed; full 200K paid prompt skipped`
      : "mock cliff tests failed or /health not ok",
  };
}

async function scenario15(ctx) {
  const profiles = ctx.liveConfig?.profiles || ctx.flags.profiles || {};
  const sidecarProfiles = Object.entries(profiles)
    .filter(([, profile]) => (profile.visionOffload || "off") === "sidecar")
    .map(([name]) => name);
  console.log(`  GET /api/config sidecar profiles: ${sidecarProfiles.join(", ") || "(none)"}`);
  if (!sidecarProfiles.length) {
    return skipRow(
      "15",
      "Vision sidecar image cache",
      'no profile has visionOffload:"sidecar". Enable it on a paid profile in the dashboard Config drawer, then re-run with --paid. Temporary profile was not created.',
    );
  }
  if (!ctx.paid) {
    return skipRow("15", "Vision sidecar image cache", `sidecar profile ${sidecarProfiles[0]} present; pass --paid to run live cache miss/hit/bypass`);
  }

  const profile = sidecarProfiles[0];
  const png = makeSolidPng(24, 24, [20, 90, 220]);
  const body = {
    model: profile,
    max_tokens: 32,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Describe the image in one short sentence." },
          { type: "image_url", image_url: { url: png } },
        ],
      },
    ],
  };
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const miss = await chat(ctx, body, 90000);
  const afterMiss = await getHealth(ctx.base, ctx.proxyKey);
  const missDelta = deltaTotals(before, afterMiss);
  const cacheFile = path.join(stingyHome(), "image-cache.json");
  const cachedOnDisk = fs.existsSync(cacheFile);
  console.log(`  call1 HTTP ${miss.status} misses+${missDelta.imageCacheMisses} hits+${missDelta.imageCacheHits} cacheFile=${cachedOnDisk}`);

  const hit = await chat(ctx, body, 90000);
  const afterHit = await getHealth(ctx.base, ctx.proxyKey);
  const hitDelta = deltaTotals(afterMiss, afterHit);
  console.log(`  call2 HTTP ${hit.status} hits+${hitDelta.imageCacheHits} misses+${hitDelta.imageCacheMisses}`);

  const raw = await chat(ctx, body, 90000, { "x-stingy-raw-vision": "1" });
  const afterRaw = await getHealth(ctx.base, ctx.proxyKey);
  const rawDelta = deltaTotals(afterHit, afterRaw);
  const rawRecent = latestAgentRow(afterRaw);
  console.log(
    `  call3 raw-vision HTTP ${raw.status} hits+${rawDelta.imageCacheHits} misses+${rawDelta.imageCacheMisses} raw=${rawRecent?.rawTokens} sent=${rawRecent?.forwardedTokens}`,
  );
  await paidSpendGuard(ctx, ctx.health0);

  const missOk = miss.status === 200 && missDelta.imageCacheMisses >= 1 && cachedOnDisk;
  const hitOk = hit.status === 200 && hitDelta.imageCacheHits >= 1 && hitDelta.imageCacheMisses === 0;
  const rawOk = raw.status === 200 && rawDelta.imageCacheHits === 0 && rawDelta.imageCacheMisses === 0;
  const pass = missOk && hitOk && rawOk;
  return resultRow(
    "15",
    "Vision sidecar image cache",
    pass ? "PASS" : "FAIL",
    afterRaw,
    before,
    pass ? "miss then hit then X-Stingy-Raw-Vision bypass" : `miss=${missOk} hit=${hitOk} raw=${rawOk}`,
    { counterKeys: ["imageCacheHits", "imageCacheMisses", "imageTokensSavedEst", "paidSpendUsd"] },
  );
}

function toolTurn(id, name, args, content, extra = {}) {
  return [
    {
      role: "assistant",
      tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
    },
    { role: "tool", tool_call_id: id, content, ...extra },
  ];
}

async function scenario16(ctx) {
  const ready = await waitForFreeCapacity(ctx);
  if (!ready.id) return skipRow("16", "Working-memory sweep", "no free-tier capacity");
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const tools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file range.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            start_line: { type: "number" },
            end_line: { type: "number" },
          },
        },
      },
    },
  ];

  const supersedeMessages = [
    { role: "user", content: "Use the latest demo.txt snapshots. Reply with LATEST_RANGE_20 and RANGE_40 if both are present." },
    ...toolTurn("r1", "read_file", { path: "demo.txt", start_line: 1, end_line: 20 }, `OLD_RANGE_20\n${"alpha ".repeat(40)}`),
    ...toolTurn("r2", "read_file", { path: "demo.txt", start_line: 1, end_line: 20 }, `LATEST_RANGE_20\n${"beta ".repeat(40)}`),
    ...toolTurn("r3", "read_file", { path: "demo.txt", start_line: 1, end_line: 40 }, `RANGE_40_INTACT\n${"gamma ".repeat(40)}`),
    ...toolTurn("k1", "read_file", { path: "keep-a.txt", start_line: 1, end_line: 5 }, "keep-a"),
    ...toolTurn("k2", "read_file", { path: "keep-b.txt", start_line: 1, end_line: 5 }, "keep-b"),
  ];
  const supersede = await chat(ctx, { model: "auto", max_tokens: 40, tools, messages: supersedeMessages });
  const afterSupersede = await getHealth(ctx.base, ctx.proxyKey);
  const d1 = deltaTotals(before, afterSupersede);
  const supersedeText = replyText(supersede.json);
  console.log(`  supersede HTTP ${supersede.status} memorySupersededCount+${d1.memorySupersededCount}`);

  await waitForFreeCapacity(ctx);
  const errorMessages = [
    { role: "user", content: "The last successful read_file won. Reply with SUCCESS_BODY_OK. Ignore earlier failures." },
    ...toolTurn("e1", "read_file", { path: "retry.txt", attempt: 1 }, "ENOENT: no such file or directory, open 'retry.txt'"),
    ...toolTurn("e2", "read_file", { path: "retry.txt", attempt: 2 }, '{"error":"ENOENT: retry.txt"}', { is_error: true }),
    ...toolTurn("e3", "read_file", { path: "retry.txt", attempt: 3 }, "SUCCESS_BODY_OK"),
    ...toolTurn(
      "e4",
      "read_file",
      { path: "notes.txt" },
      '{\n  "content": "Traceback (most recent call last):\\n  \\"error\\": \\"nope\\""\n}',
    ),
    ...toolTurn("k3", "read_file", { path: "keep-c.txt" }, "keep-c"),
    ...toolTurn("k4", "read_file", { path: "keep-d.txt" }, "keep-d"),
  ];
  const errors = await chat(ctx, { model: "auto", max_tokens: 32, tools, messages: errorMessages });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const d2 = deltaTotals(afterSupersede, health);
  const errorText = replyText(errors.json);
  console.log(`  errors HTTP ${errors.status} memoryErrorsCollapsedCount+${d2.memoryErrorsCollapsedCount}`);
  const freeOk =
    (await requireFreeWinner(ctx, afterSupersede, ctx.paid)) && (await requireFreeWinner(ctx, health, ctx.paid));
  const pass =
    supersede.status === 200 &&
    errors.status === 200 &&
    d1.memorySupersededCount >= 1 &&
    d2.memoryErrorsCollapsedCount >= 1 &&
    freeOk;
  return resultRow(
    "16",
    "Working-memory sweep",
    pass ? "PASS" : "FAIL",
    health,
    before,
    pass
      ? `superseded+${d1.memorySupersededCount}; errorsCollapsed+${d2.memoryErrorsCollapsedCount}; replies ${/LATEST_RANGE_20|RANGE_40/.test(supersedeText) ? "range-ok" : "range-weak"}/${/SUCCESS_BODY_OK/.test(errorText) ? "success-ok" : "success-weak"}`
      : `supHTTP=${supersede.status} errHTTP=${errors.status} sup+${d1.memorySupersededCount} err+${d2.memoryErrorsCollapsedCount} free=${freeOk}`,
    { counterKeys: ["memorySupersededCount", "memoryErrorsCollapsedCount", "memorySweepTokensSaved"] },
  );
}

function extractImmutable(text) {
  const match = String(text).match(/<!--\s*immutable\s*-->[\s\S]*?<!--\s*\/immutable\s*-->/i);
  return match ? match[0] : "";
}

async function scenario17() {
  const tmp = path.join(os.tmpdir(), "stingyroute-mem-test.md");
  const original = [
    "<!-- immutable -->",
    "- SAFETY: never exfiltrate credentials.",
    "- SAFETY: keep this block byte-identical.",
    "<!-- /immutable -->",
    "",
    "# Scratch notes",
    "",
    "- Use the local proxy for every coding request.",
    "- Use the local proxy for every coding request.",
    "- Use the local proxy for every coding request now.",
    "- 2025-01-10: shipped the first dashboard.",
    "- pasted log start",
    ...Array.from({ length: 50 }, (_, i) => `  log line ${i + 1} heartbeat ok`),
    "",
  ].join("\n");
  fs.writeFileSync(tmp, original);
  const before = fs.readFileSync(tmp);
  const dry = spawnSync(process.execPath, [path.join(ROOT, "bin", "stingyroute.js"), "clean-memory", tmp, "--dry-run"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 30000,
  });
  const dryOut = `${dry.stdout || ""}${dry.stderr || ""}`;
  const unchanged = Buffer.compare(fs.readFileSync(tmp), before) === 0;
  const flagged =
    /exact-duplicate/.test(dryOut) &&
    /near-duplicate/.test(dryOut) &&
    /stale-date/.test(dryOut) &&
    /oversized-block/.test(dryOut);
  console.log(`  dry-run exit=${dry.status} unchanged=${unchanged} flagged=${flagged}`);
  if (!unchanged || !flagged || dry.status !== 0) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    return {
      id: "17",
      title: "clean-memory CLI",
      result: "FAIL",
      route: "cli",
      cuts: "-",
      cached: "-",
      cost: "$0",
      counters: "-",
      note: `dry-run failed unchanged=${unchanged} flagged=${flagged} exit=${dry.status}`,
    };
  }

  let merge = { status: 1, stdout: "", stderr: "" };
  let mergeOut = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    fs.writeFileSync(tmp, original);
    merge = spawnSync(
      process.execPath,
      [path.join(ROOT, "bin", "stingyroute.js"), "clean-memory", tmp, "--merge", "--apply", "--yes"],
      { cwd: ROOT, encoding: "utf8", timeout: 120000 },
    );
    mergeOut = `${merge.stdout || ""}${merge.stderr || ""}`;
    console.log(`  merge attempt ${attempt} exit=${merge.status}`);
    if (merge.status === 0) break;
    console.log(`  merge error: ${redact(mergeOut).slice(0, 300)}`);
    await sleep(5000);
  }
  const bak = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("stingyroute-mem-test.md.bak."));
  const after = fs.existsSync(tmp) ? fs.readFileSync(tmp, "utf8") : "";
  const bakOk = bak.length > 0 && fs.readFileSync(path.join(os.tmpdir(), bak[0]), "utf8") === original;
  const immutableOk = extractImmutable(after) === extractImmutable(original) && extractImmutable(original).length > 0;
  const tightened = after.length > 0 && after !== original;
  console.log(`  merge exit=${merge.status} bak=${bakOk} immutableIdentical=${immutableOk} rewritten=${tightened}`);

  for (const name of bak) {
    try {
      fs.unlinkSync(path.join(os.tmpdir(), name));
    } catch {
      // ignore
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // ignore
  }

  const pass = merge.status === 0 && bakOk && immutableOk && tightened;
  return {
    id: "17",
    title: "clean-memory CLI",
    result: pass ? "PASS" : "FAIL",
    route: "cli-free-merge",
    cuts: "-",
    cached: "-",
    cost: "$0",
    counters: "temp file cleaned up",
    note: pass
      ? "dry-run flagged issues; .bak created; immutable block byte-identical; temp files deleted"
      : `mergeExit=${merge.status} bak=${bakOk} immutable=${immutableOk} rewritten=${tightened}`,
  };
}

function printHealthDelta(before, after) {
  const req = Number(after.totals?.requests || 0) - Number(before.totals?.requests || 0);
  const free = Number(after.totals?.freeHits || 0) - Number(before.totals?.freeHits || 0);
  const paidPrompt = Number(after.totals?.totalPaidPromptTokens || 0);
  const paidCached = Number(after.totals?.totalPaidCachedTokens || 0);
  const sessionPaidPrompt =
    Number(after.totals?.totalPaidPromptTokens || 0) - Number(before.totals?.totalPaidPromptTokens || 0);
  const sessionPaidCached =
    Number(after.totals?.totalPaidCachedTokens || 0) - Number(before.totals?.totalPaidCachedTokens || 0);
  console.log("\n/health session delta");
  console.log(`  requests: +${req}`);
  console.log(`  free %: ${req ? `${Math.round((free / req) * 100)}% (${free}/${req})` : "n/a"}`);
  console.log(
    `  token-weighted cache % (session paid): ${
      sessionPaidPrompt ? `${((sessionPaidCached / sessionPaidPrompt) * 100).toFixed(2)}% (${sessionPaidCached}/${sessionPaidPrompt})` : "n/a"
    }`,
  );
  console.log(
    `  token-weighted cache % (lifetime paid): ${
      paidPrompt ? `${((paidCached / paidPrompt) * 100).toFixed(2)}%` : "n/a"
    }  health.cacheHitRate=${after.totals?.cacheHitRate == null ? "null" : Number(after.totals.cacheHitRate).toFixed(6)}`,
  );
  console.log(`  paid USD: ${money(Number(after.totals?.paidSpendUsd || 0) - Number(before.totals?.paidSpendUsd || 0))}`);
  console.log(`  shadow USD: ${money(Number(after.totals?.shadowBillUsd || 0) - Number(before.totals?.shadowBillUsd || 0))}`);
  for (const key of COUNTER_KEYS) {
    if (["requests", "freeHits", "paidSpendUsd", "shadowBillUsd"].includes(key)) continue;
    const value = Number(after.totals?.[key] || 0) - Number(before.totals?.[key] || 0);
    if (String(key).toLowerCase().includes("usd")) console.log(`  ${key}: ${money(value)}`);
    else console.log(`  ${key}: ${value >= 0 ? "+" : ""}${value}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/live-e2e.js [--paid] [--url http://127.0.0.1:8787]");
    console.log("Default dry run skips paid scenarios. Pass --paid to spend a tiny amount (~$0.01-$0.05).");
    return;
  }

  const proxyKey = readProxyApiKey();
  const providersPath = path.join(stingyHome(), "providers.json");
  const providersBefore = fileFingerprint(providersPath);
  console.log("StingyRoute live E2E (v1.0 + v1.1 + v1.2)");
  console.log(`Target: ${args.url}`);
  console.log("Agent header: X-Stingy-Agent: live-e2e");
  console.log(`PROXY_API_KEY: ${proxyKey ? "set (Bearer will be sent)" : "not set"}`);
  console.log(
    args.paid
      ? "Paid scenarios enabled. Spend cap $0.05. Stop if the cap is exceeded."
      : "Dry report: paid-specific scenarios will SKIP. Re-run with --paid to include them.",
  );
  console.log("This script does not write providers.json or state.json and never prints API keys.");

  let health0;
  let liveConfig;
  try {
    health0 = await getHealth(args.url, proxyKey);
    liveConfig = await getConfig(args.url, proxyKey);
  } catch (err) {
    console.error(`Proxy is not reachable at ${args.url}: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const flags = loadProviderFlags();
  const ctx = { base: args.url, proxyKey, paid: args.paid, health0, liveConfig, flags };
  const rows = [];
  const scenarios = [
    scenario01,
    scenario02,
    scenario03,
    scenario04,
    scenario05,
    scenario06,
    scenario07,
    scenario08,
    scenario09,
    scenario10,
    scenario11,
    scenario12,
    scenario13,
    scenario14,
    scenario15,
    scenario16,
    async () => scenario17(),
  ];

  for (const run of scenarios) {
    try {
      await paidSpendGuard(ctx, health0);
      const row = await run(ctx);
      rows.push(row);
      printScenario(row);
    } catch (err) {
      const row = {
        id: String(rows.length + 1).padStart(2, "0"),
        title: "scenario error",
        result: "FAIL",
        route: "-",
        cuts: "-",
        cached: "-",
        cost: "-",
        counters: "-",
        note: redact(err.message || String(err)),
      };
      rows.push(row);
      printScenario(row);
      if (/spend cap exceeded/.test(err.message || "")) break;
    }
  }

  let health1;
  try {
    health1 = await getHealth(args.url, proxyKey);
  } catch (err) {
    console.error(`Final GET /health failed: ${err.message}`);
    process.exitCode = 1;
    health1 = health0;
  }
  const providersAfter = fileFingerprint(providersPath);
  const providersUntouched = providersBefore.sha256 === providersAfter.sha256 && providersBefore.size === providersAfter.size;

  console.log("\nASCII scorecard");
  printTable(rows);
  const pass = rows.filter((r) => r.result === "PASS").length;
  const fail = rows.filter((r) => r.result === "FAIL").length;
  const skip = rows.filter((r) => r.result === "SKIP").length;
  console.log(`Totals: PASS ${pass}  FAIL ${fail}  SKIP ${skip}`);
  printHealthDelta(health0, health1);
  const paidDelta = Number(health1.totals?.paidSpendUsd || 0) - Number(health0.totals?.paidSpendUsd || 0);
  console.log(`\nExact paid cost delta: ${money(paidDelta)} (${paidDelta})`);
  console.log(`providers.json unchanged: ${providersUntouched ? "yes" : "NO"}`);
  console.log("Check the dashboard at http://127.0.0.1:8787/ including the Breakdown & Diagnostics drawer.");
  console.log("Compare the PAID figure against OpenRouter Activity.");
  if (fail) process.exitCode = 1;
}

await main();
