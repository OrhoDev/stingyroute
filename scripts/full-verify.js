#!/usr/bin/env node
/**
 * Standalone live verification for a running StingyRoute proxy.
 * Not part of `npm test`. Does not modify providers.json or state.json.
 * Never prints API keys or prompt contents.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "full-verify";
const FAKE_SECRET = "sk-testfake00000000000000000000";
const THINK_MARKER = "THINK_VERIFY_MARKER_9f3a";
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function parseArgs(argv) {
  const args = { paid: false, burst: 12, url: "http://127.0.0.1:8787" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--paid") args.paid = true;
    else if (token === "--burst") args.burst = Math.max(1, Number(argv[++i]) || 12);
    else if (token.startsWith("--burst=")) args.burst = Math.max(1, Number(token.slice(8)) || 12);
    else if (token === "--url") args.url = String(argv[++i] || args.url).replace(/\/$/, "");
    else if (token.startsWith("--url=")) args.url = token.slice(6).replace(/\/$/, "");
    else if (token === "--help" || token === "-h") args.help = true;
  }
  return args;
}

function readProxyApiKey() {
  if (process.env.PROXY_API_KEY) return process.env.PROXY_API_KEY;
  const files = [path.join(process.cwd(), ".env"), path.join(ROOT, ".env"), path.join(os.homedir(), ".stingyroute", ".env")];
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

function headers(proxyKey, extra = {}) {
  const out = {
    "content-type": "application/json",
    "x-stingy-agent": AGENT,
    ...extra,
  };
  if (proxyKey) out.authorization = `Bearer ${proxyKey}`;
  return out;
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
  } finally {
    clearTimeout(timer);
  }
}

async function getHealth(base, proxyKey) {
  const res = await fetchRaw(`${base}/health`, { headers: headers(proxyKey) }, 15000);
  if (!res.ok || !res.json) throw new Error(`GET /health failed (${res.status})`);
  return res.json;
}

async function getModels(base, proxyKey) {
  const res = await fetchRaw(`${base}/v1/models`, { headers: headers(proxyKey) }, 15000);
  return res.json?.data?.map((row) => row.id) || [];
}

function latestAgentRow(health) {
  return (health.recent || []).find((row) => row.agent === AGENT) || null;
}

function money(value) {
  const n = Number(value) || 0;
  if (n === 0) return "$0";
  if (Math.abs(n) < 0.0001) return `$${n.toFixed(6)}`;
  return `$${n.toFixed(4)}`;
}

function ms(value) {
  if (value == null || Number.isNaN(value)) return "-";
  return `${Math.round(value)}ms`;
}

function pad(value, width) {
  const text = String(value ?? "");
  if (text.length > width) return `${text.slice(0, Math.max(0, width - 1))}…`;
  return text + " ".repeat(width - text.length);
}

function skipReasonsText(reasons) {
  if (!Array.isArray(reasons) || !reasons.length) return "(none)";
  return reasons.map((item) => `${item.id}:${item.reason}`).join(", ");
}

function routeText(row) {
  if (!row) return "-";
  return Array.isArray(row.route) ? row.route.join(" -> ") : String(row.provider || "-");
}

function tokenCuts(row) {
  if (!row) return "-";
  const raw = Number(row.rawTokens || 0);
  const sent = Number(row.forwardedTokens || 0);
  return `${raw}->${sent} (-${Math.max(0, raw - sent)})`;
}

function metricsFrom(result, health, startedAt = 0) {
  const recent = latestAgentRow(health);
  const fresh = Boolean(recent && (!startedAt || Date.parse(recent.at) >= startedAt - 1500));
  const row = fresh ? recent : null;
  return {
    latency: ms(result?.latencyMs),
    latencyMs: result?.latencyMs ?? null,
    routePath: routeText(row),
    skipReasons: skipReasonsText(row?.skipReasons),
    tokenCuts: tokenCuts(row),
    cached: row ? String(row.cached || 0) : "-",
    cost: row ? money(row.costUsd) : "-",
    recent: row,
  };
}

function skipRow(scenario, note) {
  return {
    scenario,
    result: "SKIP",
    latency: "-",
    routePath: "-",
    skipReasons: "-",
    tokenCuts: "-",
    cached: "-",
    cost: "-",
    note,
  };
}

function keyedProviders(health, pred = () => true) {
  return Object.entries(health.quotas || {})
    .filter(([, q]) => q && q.enabled !== false && q.hasKey && pred(q))
    .map(([id]) => id);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    const id = freeCapacityId(health, pred);
    if (id) return { health, id };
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

function blobDirs() {
  return [
    path.join(os.homedir(), ".stingyroute", "blobs"),
    path.join(process.cwd(), "blobs"),
    process.env.BLOB_SPILLOVER_DIR,
    process.env.STINGYROUTE_HOME ? path.join(process.env.STINGYROUTE_HOME, "blobs") : null,
  ].filter(Boolean);
}

function countBlobs() {
  let count = 0;
  const seen = new Set();
  for (const dir of blobDirs()) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    count += fs.readdirSync(resolved).filter((name) => name.endsWith(".txt")).length;
  }
  return count;
}

function replyText(json) {
  const message = json?.choices?.[0]?.message;
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((part) => part?.text || "").join("\n");
  return "";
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

function strictLookupTool() {
  return {
    type: "function",
    function: {
      name: "lookup_sku",
      description: "Look up warehouse quantity for a SKU.",
      strict: true,
      parameters: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        additionalProperties: false,
        properties: {
          sku: { type: "string", enum: ["WIDGET-42", "SKU-1", "SKU-2"] },
        },
        required: ["sku"],
      },
    },
  };
}

function priceTools() {
  return [
    {
      type: "function",
      function: {
        name: "get_price",
        description: "Return the price for a SKU.",
        parameters: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_stock",
        description: "Return stock for a SKU.",
        parameters: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
        },
      },
    },
  ];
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

function loopMessages(name, args) {
  const call = (id) => ({
    id,
    type: "function",
    function: { name, arguments: args },
  });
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

async function chat(base, proxyKey, body, timeoutMs = 90000) {
  const started = Date.now();
  const res = await fetchRaw(
    `${base}/v1/chat/completions`,
    { method: "POST", headers: headers(proxyKey), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

async function messagesApi(base, proxyKey, body, timeoutMs = 90000) {
  const started = Date.now();
  const res = await fetchRaw(
    `${base}/v1/messages`,
    { method: "POST", headers: headers(proxyKey), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

function printTable(rows) {
  const cols = [
    ["Scenario", 28],
    ["Result", 6],
    ["Latency", 9],
    ["Route", 42],
    ["Cuts", 20],
    ["Cached", 7],
    ["Cost", 10],
  ];
  const line = `+${cols.map(([, w]) => "-".repeat(w + 2)).join("+")}+`;
  console.log(line);
  console.log(`| ${cols.map(([name, w]) => pad(name, w)).join(" | ")} |`);
  console.log(line);
  for (const row of rows) {
    console.log(
      `| ${pad(row.scenario, 28)} | ${pad(row.result, 6)} | ${pad(row.latency, 9)} | ${pad(row.routePath, 42)} | ${pad(row.tokenCuts, 20)} | ${pad(row.cached, 7)} | ${pad(row.cost, 10)} |`,
    );
  }
  console.log(line);
}

async function scenarioHealth(ctx) {
  const started = Date.now();
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const models = await getModels(ctx.base, ctx.proxyKey);
  const configured = [];
  const missing = [];
  for (const [id, quota] of Object.entries(health.quotas || {})) {
    if (quota.enabled === false) continue;
    if (quota.hasKey) configured.push(id);
    else missing.push(id);
  }
  const csrf = await fetchRaw(
    `${ctx.base}/health`,
    { headers: { ...headers(ctx.proxyKey), origin: "https://evil.example" } },
    15000,
  );
  const latencyMs = Date.now() - started;
  console.log(`  Configured (enabled + key): ${configured.join(", ") || "(none)"}`);
  console.log(`  missing-key (enabled): ${missing.join(", ") || "(none)"}`);
  console.log(`  Profiles: ${models.filter((id) => health.quotas?.[id] == null).join(", ") || models.join(", ")}`);
  console.log(`  Origin CSRF HTTP ${csrf.status} (want 403)`);
  const pass = health.ok === true && csrf.status === 403 && configured.length > 0;
  return {
    scenario: "1 Health + CSRF",
    result: pass ? "PASS" : "FAIL",
    latency: ms(latencyMs),
    routePath: "-",
    skipReasons: missing.length ? missing.map((id) => `${id}:missing-key`).join(", ") : "(none)",
    tokenCuts: "-",
    cached: "-",
    cost: "$0",
    note: pass ? `keyed=${configured.length} missing=${missing.length} csrf=403` : `csrf=${csrf.status} keyed=${configured.length}`,
    health,
    models,
  };
}

async function runToolRound(ctx, profile) {
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: profile,
    max_tokens: 120,
    tool_choice: "required",
    tools: [strictLookupTool()],
    messages: [{ role: "user", content: "Call lookup_sku for WIDGET-42. Do not answer from memory." }],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const calls = toolCallsOf(result.json);
  const valid =
    result.status === 200 &&
    calls.length > 0 &&
    calls.every((call) => call.function?.name && typeof call.function?.arguments === "string");
  let argsOk = false;
  try {
    argsOk = calls.length > 0 && calls.every((call) => JSON.parse(call.function.arguments || "{}"));
  } catch {
    argsOk = false;
  }
  console.log(`  [${profile}] HTTP ${result.status} tool_calls=${calls.length} argsJson=${argsOk ? "yes" : "no"}`);
  console.log(`  routePath: ${routeText(latestAgentRow(health))}`);
  console.log(`  skipReasons: ${skipReasonsText(latestAgentRow(health)?.skipReasons)}`);
  return { result, health, valid: valid && argsOk, calls };
}

async function scenarioStrictTools(ctx) {
  const auto = await runToolRound(ctx, "auto");
  let paid = null;
  if (ctx.paid) paid = await runToolRound(ctx, "cheap-smart");
  const pass = auto.valid && (!ctx.paid || paid?.valid);
  const health = paid?.health || auto.health;
  return {
    scenario: "2a Strict tool schema",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(paid?.result || auto.result, health),
    note: pass ? `auto tool_calls ok${ctx.paid ? "; cheap-smart ok" : ""}` : `auto HTTP ${auto.result.status}`,
  };
}

async function runStreamTools(ctx, profile) {
  const started = Date.now();
  const res = await fetchRaw(
    `${ctx.base}/v1/chat/completions`,
    {
      method: "POST",
      headers: headers(ctx.proxyKey),
      body: JSON.stringify({
        model: profile,
        stream: true,
        max_tokens: 120,
        tool_choice: "required",
        tools: [strictLookupTool()],
        messages: [{ role: "user", content: "Call lookup_sku for WIDGET-42." }],
      }),
    },
    90000,
  );
  const assembled = assembleStreamToolCalls(res.text);
  let argsOk = false;
  try {
    argsOk = assembled.calls.length > 0 && assembled.calls.every((call) => JSON.parse(call.arguments || "{}"));
  } catch {
    argsOk = false;
  }
  const health = await getHealth(ctx.base, ctx.proxyKey);
  console.log(
    `  [${profile}] stream HTTP ${res.status} calls=${assembled.calls.length} json=${argsOk ? "yes" : "no"} finish=${assembled.finish || "-"} done=${assembled.done ? "yes" : "no"}`,
  );
  const finishOk = assembled.finish === "tool_calls";
  return {
    result: { ...res, latencyMs: Date.now() - started },
    health,
    finish: assembled.finish,
    pass: res.status === 200 && argsOk && finishOk && assembled.done,
  };
}

async function scenarioStreamTools(ctx) {
  let auto = await runStreamTools(ctx, "auto");
  for (let i = 0; i < 2 && !auto.pass; i += 1) {
    console.log("  retrying streamed tool call");
    auto = await runStreamTools(ctx, "auto");
  }
  let paid = null;
  if (ctx.paid) {
    paid = await runStreamTools(ctx, "cheap-smart");
    for (let i = 0; i < 2 && !paid.pass; i += 1) paid = await runStreamTools(ctx, "cheap-smart");
  }
  const pass = auto.pass && (!ctx.paid || paid?.pass);
  return {
    scenario: "2b Streamed tool call",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(paid?.result || auto.result, paid?.health || auto.health),
    note: pass ? `reassembled args + [DONE]; finish=${auto.finish || "-"}` : `stream tool assembly failed; finish=${auto.finish || "-"}`,
  };
}

async function runParallelTools(ctx, profile) {
  const first = await chat(ctx.base, ctx.proxyKey, {
    model: profile,
    max_tokens: 160,
    tool_choice: "required",
    tools: priceTools(),
    messages: [
      {
        role: "user",
        content: "Call get_price for SKU-1 and call get_price for SKU-2 in parallel. Do not answer yet.",
      },
    ],
  });
  const calls = toolCallsOf(first.json);
  const health1 = await getHealth(ctx.base, ctx.proxyKey);
  console.log(`  [${profile}] turn1 HTTP ${first.status} tool_calls=${calls.length} route=${routeText(latestAgentRow(health1))}`);
  if (first.status !== 200 || calls.length < 2) {
    return { pass: false, result: first, health: health1, note: `got ${calls.length} tool_calls` };
  }
  const follow = [
    { role: "user", content: "Call get_price for SKU-1 and call get_price for SKU-2 in parallel. Do not answer yet." },
    first.json.choices[0].message,
  ];
  for (const call of calls) {
    let sku = "SKU-1";
    try {
      sku = JSON.parse(call.function?.arguments || "{}").sku || sku;
    } catch {
      sku = "SKU-1";
    }
    follow.push({
      role: "tool",
      tool_call_id: call.id,
      content: JSON.stringify({ sku, price: sku === "SKU-2" ? 9 : 5 }),
    });
  }
  follow.push({ role: "user", content: "Report both prices from the tool results." });
  const second = await chat(ctx.base, ctx.proxyKey, {
    model: profile,
    max_tokens: 80,
    tools: priceTools(),
    messages: follow,
  });
  const health2 = await getHealth(ctx.base, ctx.proxyKey);
  const text = replyText(second.json);
  const both = /5/.test(text) && /9/.test(text);
  console.log(`  [${profile}] turn2 HTTP ${second.status} bothPrices=${both ? "yes" : "no"}`);
  return {
    pass: second.status === 200 && (both || toolCallsOf(second.json).length >= 0) && second.status !== 400,
    result: second,
    health: health2,
    note: `parallel=${calls.length}; turn2 HTTP ${second.status}`,
    both,
  };
}

async function scenarioParallelTools(ctx) {
  const auto = await runParallelTools(ctx, "auto");
  let paid = null;
  if (ctx.paid) paid = await runParallelTools(ctx, "cheap-smart");
  const pass = auto.pass && auto.both && (!ctx.paid || (paid?.pass && paid?.both));
  return {
    scenario: "2c Parallel tool calls",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(auto.result, auto.health),
    note: pass ? auto.note : auto.note || "parallel round-trip failed",
  };
}

async function scenarioHandoff(ctx, health0) {
  const toolCapable = keyedProviders(health0, (q) => q.supportsTools);
  if (toolCapable.length < 2) {
    return skipRow("2d Cross-provider handoff", `need >=2 tool providers, have ${toolCapable.length}`);
  }
  const first = await chat(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 80,
    tool_choice: "required",
    tools: [strictLookupTool()],
    messages: [{ role: "user", content: "Call lookup_sku for WIDGET-42." }],
  });
  const health1 = await getHealth(ctx.base, ctx.proxyKey);
  const winner1 = latestAgentRow(health1)?.provider;
  const geminiId = "gemini_fn_lookup_sku_7f3a";
  const second = await chat(ctx.base, ctx.proxyKey, {
    model: "cheap-fast",
    max_tokens: 80,
    tools: [strictLookupTool()],
    messages: [
      { role: "user", content: "Call lookup_sku for WIDGET-42." },
      {
        role: "assistant",
        tool_calls: [
          {
            id: geminiId,
            type: "function",
            function: { name: "lookup_sku", arguments: '{"sku":"WIDGET-42"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: geminiId, content: JSON.stringify({ sku: "WIDGET-42", qty: 17 }) },
      { role: "user", content: "Report the quantity from the tool result." },
    ],
  });
  const health2 = await getHealth(ctx.base, ctx.proxyKey);
  const winner2 = latestAgentRow(health2)?.provider;
  console.log(`  turn1 HTTP ${first.status} winner=${winner1 || "-"}`);
  console.log(`  turn2 HTTP ${second.status} winner=${winner2 || "-"} arbitrary tool_call_id accepted`);
  console.log(`  skipReasons: ${skipReasonsText(latestAgentRow(health2)?.skipReasons)}`);
  const pass = first.status === 200 && second.status === 200 && second.status !== 400;
  return {
    scenario: "2d Cross-provider handoff",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(second, health2),
    note: pass ? `t1=${winner1 || "?"} t2=${winner2 || "?"} id handoff ok` : `HTTP ${first.status}/${second.status}`,
  };
}

async function scenarioPaidCache(ctx) {
  if (!ctx.paid) return skipRow("3 Paid cache climb", "pass --paid to run (~$0.02-$0.05)");
  const system = staticSystemPrompt();
  const tools = [strictLookupTool()];
  const messages = [
    { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` },
    { role: "user", content: "Look up SKU WIDGET-42 with lookup_sku and then report the quantity." },
  ];
  const turns = [];
  let totalCost = 0;
  let totalLatency = 0;
  let lastHealth = null;
  for (let turn = 1; turn <= 5; turn += 1) {
    messages[0] = { role: "system", content: `${system}\nCurrent time: ${new Date().toISOString()}` };
    const result = await chat(ctx.base, ctx.proxyKey, {
      model: "cheap-smart",
      max_tokens: 120,
      tools,
      messages,
    });
    totalLatency += result.latencyMs;
    lastHealth = await getHealth(ctx.base, ctx.proxyKey);
    const recent = latestAgentRow(lastHealth);
    const usage = result.json?.usage || {};
    const prompt = usage.prompt_tokens || recent?.prompt || 0;
    const cached = usage.prompt_tokens_details?.cached_tokens || recent?.cached || 0;
    const pct = prompt ? Math.round((cached / prompt) * 100) : 0;
    const cost = recent?.costUsd || 0;
    totalCost += cost;
    const toolCalls = toolCallsOf(result.json);
    console.log(
      `  Turn ${turn}: HTTP ${result.status} prompt=${prompt} cached=${cached} cache=${pct}% cost=${money(cost)} tools=${toolCalls.length} route=${routeText(recent)}`,
    );
    turns.push({ turn, status: result.status, prompt, cached, pct, cost, toolCalls, json: result.json });
    if (result.status !== 200) break;
    const message = result.json?.choices?.[0]?.message || { role: "assistant", content: "" };
    messages.push(message);
    if (toolCalls.length) {
      for (const call of toolCalls) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ sku: "WIDGET-42", qty: 17, bin: "N-14" }),
        });
      }
      messages.push({ role: "user", content: "Use the tool result. Report the quantity for WIDGET-42, then stop." });
    } else {
      messages.push({ role: "user", content: "Call lookup_sku for WIDGET-42 if you have not already, then report qty." });
    }
  }
  const later = turns.slice(1);
  const cacheClimbed = later.some((t) => t.pct > 0 || t.cached > 0);
  const pass = turns.length === 5 && turns.every((t) => t.status === 200) && cacheClimbed;
  return {
    scenario: "3 Paid cache climb",
    result: pass ? "PASS" : "FAIL",
    latency: ms(totalLatency),
    routePath: routeText(latestAgentRow(lastHealth)),
    skipReasons: skipReasonsText(latestAgentRow(lastHealth)?.skipReasons),
    tokenCuts: tokenCuts(latestAgentRow(lastHealth)),
    cached: later.length ? String(later[later.length - 1].cached) : "0",
    cost: money(totalCost),
    note: `cacheClimb=${cacheClimbed ? "yes" : "no"} turns=${turns.length}`,
  };
}

async function scenarioDom(ctx) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    last = await runDomOnce(ctx);
    if (last.result === "PASS") return last;
    console.log(`  retry ${attempt}/3 after ${last.note}`);
  }
  return last;
}

async function runDomOnce(ctx) {
  await waitForFreeCapacity(ctx);
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const html = noisyHtml();
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 80,
    tools: [
      {
        type: "function",
        function: { name: "read_page", description: "Return the current page HTML.", parameters: { type: "object", properties: {} } },
      },
    ],
    messages: [
      { role: "user", content: "Read the tool result. Report the SKU value. Do not invent secrets." },
      { role: "assistant", tool_calls: [{ id: "call_page", type: "function", function: { name: "read_page", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_page", content: html },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const reply = replyText(result.json);
  const dDom = (health.totals.domCuts || 0) - (before.totals.domCuts || 0);
  const dB64 = (health.totals.base64Cuts || 0) - (before.totals.base64Cuts || 0);
  const dSec = (health.totals.secretsRedacted || 0) - (before.totals.secretsRedacted || 0);
  const echoed = reply.includes("sk-testfake");
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  console.log(`  payload bytes=${html.length} raw ${raw} -> sent ${sent}`);
  console.log(`  cuts delta: dom=${dDom} base64=${dB64} secrets=${dSec}`);
  console.log(`  reply echoed fake marker: ${echoed ? "YES" : "no"}`);
  console.log(`  routePath: ${routeText(recent)} skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  if (recent?.failovers?.length) console.log(`  failovers: ${recent.failovers.map((item) => `${item.id}:${item.reason}`).join(", ")}`);
  const freeWinner = winnerIsFree(health);
  const secretsOk = freeWinner ? dSec > 0 : true;
  const countersOk = raw > sent && dDom > 0 && dB64 > 0 && secretsOk;
  const pass = result.status === 200 && countersOk && !echoed && freeWinner;
  return {
    scenario: "4a DOM/base64/secrets",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass
      ? `dom+${dDom} b64+${dB64} sec+${dSec}`
      : `HTTP ${result.status} freeWinner=${freeWinner} counters=${countersOk} echo=${echoed} sec+${dSec}`,
  };
}

async function scenarioCodePreserve(ctx) {
  if (!ctx.paid) return skipRow("4b Code preservation", "coding/light profile is paid; pass --paid");
  const snippet = [
    "{",
    '  "keepNull": null,',
    '  "keepEmpty": [],',
    '  "name": "diff"',
    "}",
    "",
    "function add(a, b) {",
    "  return a + b;",
    "}",
  ].join("\n");
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "coding",
    max_tokens: 120,
    tools: [
      {
        type: "function",
        function: { name: "read_diff", description: "Return a code diff.", parameters: { type: "object", properties: {} } },
      },
    ],
    messages: [
      { role: "user", content: "Read the tool output. Reply with the exact function body line that returns a + b, and say whether keepNull is present." },
      { role: "assistant", tool_calls: [{ id: "call_diff", type: "function", function: { name: "read_diff", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_diff", content: snippet },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const text = replyText(result.json);
  const keptReturn = /return a \+ b/.test(text);
  const keptNull = /keepNull|null/i.test(text);
  console.log(`  HTTP ${result.status} returnLine=${keptReturn ? "yes" : "no"} nullMention=${keptNull ? "yes" : "no"}`);
  const pass = result.status === 200 && keptReturn;
  return {
    scenario: "4b Code preservation",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass ? "indented return preserved" : `HTTP ${result.status}`,
  };
}

async function scenarioHistoryTruncation(ctx) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    last = await runHistoryOnce(ctx);
    if (last.result === "PASS") return last;
    console.log(`  retry ${attempt}/3 after ${last.note}`);
  }
  return last;
}

async function runHistoryOnce(ctx) {
  await waitForFreeCapacity(ctx);
  const beforeBlobs = countBlobs();
  const tools = [
    {
      type: "function",
      function: { name: "read_chunk", description: "Return a large chunk.", parameters: { type: "object", properties: { n: { type: "number" } } } },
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
      content: `CHUNK-${i}\n${"Z".repeat(10 * 1024)}`,
    });
  }
  const result = await chat(ctx.base, ctx.proxyKey, { model: "auto", max_tokens: 24, tools, messages }, 120000);
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const afterBlobs = countBlobs();
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const dropped = raw > sent;
  const freeWinner = winnerIsFree(health);
  console.log(`  HTTP ${result.status} raw ${raw} -> sent ${sent} freeWinner=${freeWinner ? "yes" : "no"}`);
  console.log(`  blob files ${beforeBlobs} -> ${afterBlobs}`);
  console.log(`  routePath: ${routeText(recent)} skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  if (recent?.failovers?.length) console.log(`  failovers: ${recent.failovers.map((item) => `${item.id}:${item.reason}`).join(", ")}`);
  const pass = result.status === 200 && dropped && freeWinner;
  return {
    scenario: "4c History truncation",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass
      ? `tokens dropped; blobs ${beforeBlobs}->${afterBlobs}${afterBlobs > beforeBlobs ? "" : " (10KB < 12KB spill cap)"}`
      : `HTTP ${result.status} drop=${dropped} freeWinner=${freeWinner}`,
  };
}

async function scenarioThinkStrip(ctx) {
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 24,
    messages: [
      { role: "user", content: "Remember the plan." },
      {
        role: "assistant",
        content: `<think>lots of old reasoning ${THINK_MARKER} should be stripped</think>\nThe plan is ready.`,
      },
      { role: "user", content: "Reply with the single word clean." },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const echoed = replyText(result.json).includes(THINK_MARKER);
  console.log(`  HTTP ${result.status} think marker echoed: ${echoed ? "YES" : "no"}`);
  const pass = result.status === 200 && !echoed;
  return {
    scenario: "4d Think-tag strip",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass ? "round-trip clean" : `HTTP ${result.status} echo=${echoed}`,
  };
}

async function scenarioVision(ctx) {
  await waitForFreeCapacity(ctx, 90000, (q) => q.supportsVision);
  const startedAt = Date.now();
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "cheap-vision",
    max_tokens: 32,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "This is a 1x1 PNG. Reply with the word pixel." },
          { type: "image_url", image_url: { url: TINY_PNG } },
        ],
      },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const metrics = metricsFrom(result, health, startedAt);
  const recent = metrics.recent;
  const visionKeyed = keyedProviders(health, (q) => q.supportsVision);
  const skips = recent?.skipReasons || [];
  const textOnly = ["groq-free", "vaaya-free"];
  const skippedClean = textOnly.every((id) => {
    const quota = health.quotas?.[id];
    if (!quota || quota.enabled === false) return true;
    return skips.some((item) => item.id === id) || !(recent?.route || []).includes(id);
  });
  console.log(`  Vision-capable keyed: ${visionKeyed.join(", ") || "(none)"}`);
  console.log(`  routePath: ${metrics.routePath}`);
  console.log(`  skipReasons: ${metrics.skipReasons}`);
  if (result.status !== 200) {
    const err = String(result.json?.error?.message || result.text || "").slice(0, 160);
    console.log(`  error: ${err}`);
  }
  if (!visionKeyed.length) {
    return { scenario: "5a Vision cheap-vision", result: "SKIP", ...metrics, note: "no vision provider keyed" };
  }
  const pass = result.status === 200 && skippedClean && !(recent?.route || []).some((id) => textOnly.includes(id));
  return {
    scenario: "5a Vision cheap-vision",
    result: pass ? "PASS" : "FAIL",
    ...metrics,
    note: pass ? `winner ${recent?.provider}; text-only skipped` : `HTTP ${result.status}`,
  };
}

async function scenarioBodyCap(ctx, health0) {
  const vaaya = health0.quotas?.["vaaya-free"];
  const vaayaReady = Boolean(vaaya && vaaya.enabled !== false && vaaya.hasKey);
  if (!vaayaReady) return skipRow("5b Body cap 600KB", "vaaya-free unconfigured");
  const payload = `${"N".repeat(600 * 1024)}\nSKU=OVERSIZE-1`;
  const result = await chat(
    ctx.base,
    ctx.proxyKey,
    {
      model: "auto",
      max_tokens: 24,
      messages: [
        { role: "user", content: "Reply with the SKU from the tool result." },
        { role: "assistant", tool_calls: [{ id: "call_big", type: "function", function: { name: "read_page", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_big", content: payload },
      ],
    },
    120000,
  );
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const skipped = (recent?.skipReasons || []).find((item) => item.id === "vaaya-free");
  const failover = (recent?.failovers || []).find((item) => item.id === "vaaya-free");
  console.log(`  routePath: ${routeText(recent)}`);
  console.log(`  skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  const clean = (skipped && (skipped.reason === "max-body" || skipped.reason === "missing-key")) || failover?.reason === "max-body";
  const pass = result.status === 200 && clean;
  return {
    scenario: "5b Body cap 600KB",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass ? `vaaya-free ${skipped?.reason || failover?.reason}` : `HTTP ${result.status}`,
  };
}

async function scenarioCodingPrivacy(ctx, health0) {
  const trainingFree = Object.entries(health0.quotas || {})
    .filter(([, q]) => q.enabled !== false && q.isFree && q.mayLogOrTrain)
    .map(([id]) => id);
  console.log(`  Free logging/training providers: ${trainingFree.join(", ") || "(none)"}`);
  if (!ctx.paid) {
    return skipRow("5c Coding excludeTraining", `pass --paid to observe coding skipReasons; logging free=${trainingFree.join(",") || "none"}`);
  }
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "coding",
    max_tokens: 24,
    messages: [{ role: "user", content: "Reply with the single word ok." }],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestAgentRow(health);
  const skips = recent?.skipReasons || [];
  console.log(`  routePath: ${routeText(recent)}`);
  console.log(`  skipReasons: ${skipReasonsText(skips)}`);
  const trainingSkipped = trainingFree.every((id) => skips.some((item) => item.id === id && (item.reason === "training" || item.reason === "missing-key")));
  const pass = result.status === 200 && (trainingFree.length === 0 || trainingSkipped);
  return {
    scenario: "5c Coding excludeTraining",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(result, health),
    note: pass ? `skipped ${trainingFree.join(",") || "none"}` : `HTTP ${result.status}`,
  };
}

async function scenarioTerse(ctx, models) {
  if (!models.includes("auto-terse")) return skipRow("6 Output-style A/B", "auto-terse profile missing");
  const prompt = "Summarize in one paragraph why prefix-stable prompts help LLM cache hits.";
  async function runProfile(model) {
    const samples = [];
    for (let i = 0; i < 2; i += 1) {
      const result = await chat(ctx.base, ctx.proxyKey, {
        model,
        max_tokens: 180,
        messages: [{ role: "user", content: prompt }],
      });
      const health = await getHealth(ctx.base, ctx.proxyKey);
      const recent = latestAgentRow(health);
      samples.push({
        status: result.status,
        latencyMs: result.latencyMs,
        completion: result.json?.usage?.completion_tokens || recent?.completion || 0,
        health,
        result,
      });
    }
    const ok = samples.filter((s) => s.status === 200);
    const avgOut = ok.length ? ok.reduce((s, x) => s + x.completion, 0) / ok.length : 0;
    const avgLat = ok.length ? ok.reduce((s, x) => s + x.latencyMs, 0) / ok.length : 0;
    return { samples, avgOut, avgLat, ok: ok.length, last: samples[samples.length - 1] };
  }
  const off = await runProfile("auto");
  const terse = await runProfile("auto-terse");
  const delta = off.avgOut ? Math.round((1 - terse.avgOut / off.avgOut) * 100) : 0;
  console.log(`  auto avg output tokens=${off.avgOut.toFixed(1)} latency=${ms(off.avgLat)}`);
  console.log(`  auto-terse avg output tokens=${terse.avgOut.toFixed(1)} latency=${ms(terse.avgLat)}`);
  console.log(`  output-token delta: ${delta}%`);
  const pass = off.ok === 2 && terse.ok === 2;
  return {
    scenario: "6 Output-style A/B",
    result: pass ? "PASS" : "FAIL",
    ...metricsFrom(terse.last?.result, terse.last?.health),
    latency: ms((off.avgLat + terse.avgLat) / 2),
    note: `off ${off.avgOut.toFixed(0)} vs terse ${terse.avgOut.toFixed(0)} tok (${delta}%)`,
  };
}

async function scenarioLoop(ctx) {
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
  const jsonRes = await chat(ctx.base, ctx.proxyKey, clickBody);
  const sseStarted = Date.now();
  const sseRes = await fetchRaw(
    `${ctx.base}/v1/chat/completions`,
    { method: "POST", headers: headers(ctx.proxyKey), body: JSON.stringify({ ...clickBody, stream: true }) },
    30000,
  );
  const sseLatency = Date.now() - sseStarted;
  const jsonBlocked = /BLOCKED: Loop detected/.test(replyText(jsonRes.json) || "");
  const sseBlocked = /BLOCKED: Loop detected/.test(sseRes.text) && /data: \[DONE\]/.test(sseRes.text);

  const scrollBody = {
    model: "auto",
    max_tokens: 32,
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
  };
  const scrollRes = await chat(ctx.base, ctx.proxyKey, scrollBody);
  const scrollBlocked = /BLOCKED: Loop detected/.test(replyText(scrollRes.json) || "");
  const after = await getHealth(ctx.base, ctx.proxyKey);
  const dLoops = (after.totals.loopsBlocked || 0) - (before.totals.loopsBlocked || 0);
  console.log(`  click_element JSON blocked: ${jsonBlocked ? "yes" : "no"} HTTP ${jsonRes.status}`);
  console.log(`  click_element SSE blocked: ${sseBlocked ? "yes" : "no"} HTTP ${sseRes.status}`);
  console.log(`  scroll_down blocked: ${scrollBlocked ? "YES" : "no"} HTTP ${scrollRes.status}`);
  console.log(`  loopsBlocked delta: ${dLoops}`);
  const pass = jsonRes.status === 200 && sseRes.status === 200 && jsonBlocked && sseBlocked && scrollRes.status === 200 && !scrollBlocked;
  return {
    scenario: "7 Loop breaker",
    result: pass ? "PASS" : "FAIL",
    latency: ms(jsonRes.latencyMs + sseLatency + scrollRes.latencyMs),
    routePath: routeText(latestAgentRow(after)),
    skipReasons: skipReasonsText(latestAgentRow(after)?.skipReasons),
    tokenCuts: tokenCuts(latestAgentRow(after)),
    cached: String(latestAgentRow(after)?.cached || 0),
    cost: money(latestAgentRow(after)?.costUsd || 0),
    note: pass ? `click blocked JSON+SSE; scroll allowed; loops+${dLoops}` : "loop/allowlist mismatch",
  };
}

async function scenarioAnthropic(ctx) {
  const tools = [
    {
      name: "get_time",
      description: "Return the current UTC time.",
      input_schema: { type: "object", properties: {} },
    },
  ];
  const first = await messagesApi(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 80,
    tools,
    tool_choice: { type: "any" },
    messages: [{ role: "user", content: "Call get_time now." }],
  });
  const toolUse = (first.json?.content || []).find((part) => part.type === "tool_use");
  const shapeOk = first.status === 200 && first.json?.stop_reason === "tool_use" && toolUse && toolUse.id && toolUse.name;
  console.log(`  non-stream HTTP ${first.status} stop=${first.json?.stop_reason || "-"} tool_use=${toolUse ? "yes" : "no"}`);

  let follow = { status: 0, latencyMs: 0, json: null };
  if (shapeOk) {
    follow = await messagesApi(ctx.base, ctx.proxyKey, {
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
    console.log(`  tool_result follow-up HTTP ${follow.status} stop=${follow.json?.stop_reason || "-"}`);
  }

  const streamStarted = Date.now();
  const stream = await fetchRaw(
    `${ctx.base}/v1/messages`,
    {
      method: "POST",
      headers: headers(ctx.proxyKey),
      body: JSON.stringify({
        model: "auto",
        max_tokens: 32,
        stream: true,
        messages: [{ role: "user", content: "Reply with the single word pong." }],
      }),
    },
    90000,
  );
  const streamLatency = Date.now() - streamStarted;
  const events = parseSse(stream.text).map((item) => {
    if (item.event) return item.event;
    try {
      return JSON.parse(item.data).type;
    } catch {
      return "";
    }
  });
  const startIdx = events.indexOf("message_start");
  const stopIdx = events.lastIndexOf("message_stop");
  const orderOk = stream.status === 200 && startIdx === 0 && stopIdx > startIdx;
  console.log(`  stream HTTP ${stream.status} events=${events.filter(Boolean).slice(0, 8).join(">")}${events.length > 8 ? ">…" : ""}`);
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const pass = shapeOk && follow.status === 200 && orderOk;
  return {
    scenario: "8 Anthropic messages",
    result: pass ? "PASS" : "FAIL",
    latency: ms((first.latencyMs || 0) + (follow.latencyMs || 0) + streamLatency),
    routePath: routeText(latestAgentRow(health)),
    skipReasons: skipReasonsText(latestAgentRow(health)?.skipReasons),
    tokenCuts: tokenCuts(latestAgentRow(health)),
    cached: String(latestAgentRow(health)?.cached || 0),
    cost: money(latestAgentRow(health)?.costUsd || 0),
    note: pass ? "tool_use + tool_result + SSE order" : `tool=${shapeOk} follow=${follow.status} sse=${orderOk}`,
  };
}

async function scenarioBurst(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const beforeKeys = new Set((before.recent || []).map((row) => `${row.at}|${row.provider}|${row.prompt}|${row.agent}`));
  const started = Date.now();
  const jobs = [];
  for (let i = 0; i < ctx.burst; i += 1) {
    jobs.push(
      chat(ctx.base, ctx.proxyKey, {
        model: "auto",
        max_tokens: 8,
        messages: [{ role: "user", content: `Burst ping ${i + 1}. Reply ok.` }],
      }),
    );
  }
  const results = await Promise.all(jobs);
  const latencyMs = Date.now() - started;
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const fresh = (health.recent || []).filter(
    (row) => row.agent === AGENT && !beforeKeys.has(`${row.at}|${row.provider}|${row.prompt}|${row.agent}`),
  );
  const dist = {};
  let failovers = 0;
  const skipBag = [];
  for (const row of fresh) {
    dist[row.provider] = (dist[row.provider] || 0) + 1;
    failovers += Array.isArray(row.failovers) ? row.failovers.length : 0;
    for (const item of row.skipReasons || []) skipBag.push(`${item.id}:${item.reason}`);
  }
  const httpFail = results.filter((r) => r.status !== 200).length;
  const real429 = results.filter((r) => r.status === 429).length;
  const now = Date.now();
  const newCooldowns = Object.entries(health.quotas || {})
    .filter(([id, q]) => q.cooldownUntil > now && q.cooldownUntil > (before.quotas?.[id]?.cooldownUntil || 0))
    .map(([id, q]) => `${id}~${Math.ceil((q.cooldownUntil - now) / 1000)}s`);
  console.log(`  HTTP 200: ${results.length - httpFail}/${results.length}; real 429 responses: ${real429}`);
  console.log(`  route distribution: ${Object.entries(dist).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)"}`);
  console.log(`  failover events: ${failovers}`);
  console.log(`  skipReasons: ${[...new Set(skipBag)].join(", ") || "(none)"}`);
  console.log(`  new cooldowns: ${newCooldowns.join(", ") || "none observed"}`);
  const pass = httpFail === 0 && results.length === ctx.burst;
  return {
    scenario: "9 Burst failover",
    result: pass ? "PASS" : "FAIL",
    latency: ms(latencyMs),
    routePath: Object.entries(dist).map(([k, v]) => `${k}=${v}`).join(",") || "-",
    skipReasons: [...new Set(skipBag)].join(", ") || "(none)",
    tokenCuts: fresh[0] ? tokenCuts(fresh[0]) : "-",
    cached: String(fresh.reduce((s, r) => s + (r.cached || 0), 0)),
    cost: money(fresh.reduce((s, r) => s + (r.costUsd || 0), 0)),
    note: `${results.length - httpFail}/${results.length} ok; failovers=${failovers}; 429=${real429}; cd=${newCooldowns.length}`,
    saw429: real429 > 0 || failovers > 0,
  };
}

function printHealthDelta(before, after) {
  const req = Number(after.totals?.requests || 0) - Number(before.totals?.requests || 0);
  const free = Number(after.totals?.freeHits || 0) - Number(before.totals?.freeHits || 0);
  const cache = Number(after.totals?.cacheHits || 0) - Number(before.totals?.cacheHits || 0);
  const rows = [
    ["requests", req, false],
    ["free %", req ? `${Math.round((free / req) * 100)}% (${free}/${req})` : "n/a", true],
    ["cache %", req ? `${Math.round((cache / req) * 100)}% (${cache}/${req})` : "n/a", true],
    ["paid USD", Number(after.totals?.paidSpendUsd || 0) - Number(before.totals?.paidSpendUsd || 0), false],
    ["shadow USD", Number(after.totals?.shadowBillUsd || 0) - Number(before.totals?.shadowBillUsd || 0), false],
    ["tokens cut", Number(after.totals?.tokensStripped || 0) - Number(before.totals?.tokensStripped || 0), false],
    ["loops blocked", Number(after.totals?.loopsBlocked || 0) - Number(before.totals?.loopsBlocked || 0), false],
    ["secrets redacted", Number(after.totals?.secretsRedacted || 0) - Number(before.totals?.secretsRedacted || 0), false],
  ];
  console.log("\n/health session delta");
  for (const [label, value, raw] of rows) {
    if (raw) console.log(`  ${label}: ${value}`);
    else if (String(label).includes("USD")) console.log(`  ${label}: ${money(value)}`);
    else console.log(`  ${label}: ${value >= 0 ? "+" : ""}${value}`);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/full-verify.js [--paid] [--burst N] [--url http://127.0.0.1:8787]");
    return;
  }
  const proxyKey = readProxyApiKey();
  console.log("StingyRoute full verify");
  console.log(`Target: ${args.url}`);
  console.log(`Agent header: X-Stingy-Agent: ${AGENT}`);
  console.log(`Burst: ${args.burst}`);
  console.log(`PROXY_API_KEY: ${proxyKey ? "set (Bearer will be sent)" : "not set"}`);
  console.log(args.paid ? "Paid scenarios enabled (budget about $0.02-$0.05)." : "Paid-only scenarios skipped. Re-run with --paid to include them.");
  console.log("This script does not modify providers.json or state.json.");

  let before;
  try {
    before = await getHealth(args.url, proxyKey);
  } catch (err) {
    console.error(`Proxy is not reachable at ${args.url}: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const ctx = { base: args.url, proxyKey, paid: args.paid, burst: args.burst };
  const rows = [];
  let health0 = before;
  let models = [];

  const scenarios = [
    ["1", async () => {
      const row = await scenarioHealth(ctx);
      health0 = row.health;
      models = row.models;
      return row;
    }],
    ["2a", () => scenarioStrictTools(ctx)],
    ["2b", () => scenarioStreamTools(ctx)],
    ["2c", () => scenarioParallelTools(ctx)],
    ["2d", () => scenarioHandoff(ctx, health0)],
    ["3", () => scenarioPaidCache(ctx)],
    ["4a", () => scenarioDom(ctx)],
    ["4b", () => scenarioCodePreserve(ctx)],
    ["4c", () => scenarioHistoryTruncation(ctx)],
    ["4d", () => scenarioThinkStrip(ctx)],
    ["5a", () => scenarioVision(ctx)],
    ["5b", () => scenarioBodyCap(ctx, health0)],
    ["5c", () => scenarioCodingPrivacy(ctx, health0)],
    ["6", () => scenarioTerse(ctx, models)],
    ["7", () => scenarioLoop(ctx)],
    ["8", () => scenarioAnthropic(ctx)],
    ["9", () => scenarioBurst(ctx)],
  ];

  for (const [id, run] of scenarios) {
    console.log(`\n=== Scenario ${id} ===`);
    try {
      const row = await run();
      rows.push(row);
      console.log(`  ${row.result} ${row.latency} route=${row.routePath} skips=${row.skipReasons} cuts=${row.tokenCuts} cached=${row.cached} cost=${row.cost}`);
      if (row.note) console.log(`  note: ${row.note}`);
    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
      rows.push({
        scenario: `${id} error`,
        result: "FAIL",
        latency: "-",
        routePath: "-",
        skipReasons: "-",
        tokenCuts: "-",
        cached: "-",
        cost: "-",
        note: String(err.message || err).slice(0, 80),
      });
    }
  }

  const after = await getHealth(args.url, proxyKey);
  const burst = rows.find((row) => row.scenario === "9 Burst failover");
  console.log("\n=== Summary ===");
  printTable(rows);
  console.log("\nSkip reasons by scenario");
  for (const row of rows) console.log(`  ${row.scenario}: ${row.skipReasons}`);
  printHealthDelta(before, after);

  console.log("\nStill covered only by npm test mocks");
  console.log("  - Response-side loop breaker (model emitting a 3rd identical tool call): test/server.test.js");
  console.log("  - Retry-After seconds and HTTP-date parsing: test/router.test.js");
  if (!burst?.saw429) {
    console.log("  - Live 429 failover / cooldown from a real upstream 429: no real 429 observed in this run");
  } else {
    console.log("  - Live 429/failover was observed during burst; header date parsing remains unit-tested");
  }
  console.log("  - Cross-origin dashboard write guard and PROXY_API_KEY timing-safe compare: test/server.test.js");

  const failed = rows.filter((row) => row.result === "FAIL").length;
  console.log(
    `\n${rows.filter((r) => r.result === "PASS").length} PASS, ${failed} FAIL, ${rows.filter((r) => r.result === "SKIP").length} SKIP`,
  );
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
