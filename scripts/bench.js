#!/usr/bin/env node
/**
 * Standalone live benchmark for a running StingyRoute proxy.
 * Not part of `npm test`. Does not modify providers.json or wipe state.json.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "heavy-bench";
const FAKE_SECRET = "sk-testfake00000000000000000000";
const TINY_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function parseArgs(argv) {
  const args = { paid: false, burst: 10, url: "http://127.0.0.1:8787", terseProfile: "auto-terse" };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--paid") args.paid = true;
    else if (token === "--burst") args.burst = Math.max(1, Number(argv[++i]) || 10);
    else if (token.startsWith("--burst=")) args.burst = Math.max(1, Number(token.slice(8)) || 10);
    else if (token === "--url") args.url = String(argv[++i] || args.url).replace(/\/$/, "");
    else if (token.startsWith("--url=")) args.url = token.slice(6).replace(/\/$/, "");
    else if (token === "--terse-profile") args.terseProfile = String(argv[++i] || args.terseProfile);
    else if (token.startsWith("--terse-profile=")) args.terseProfile = token.slice(16);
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

async function fetchJson(url, options = {}, timeoutMs = 90000) {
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
  const res = await fetchJson(`${base}/health`, { headers: headers(proxyKey) }, 15000);
  if (!res.ok || !res.json) throw new Error(`GET /health failed (${res.status})`);
  return res.json;
}

async function getModels(base, proxyKey) {
  const res = await fetchJson(`${base}/v1/models`, { headers: headers(proxyKey) }, 15000);
  return res.json?.data?.map((row) => row.id) || [];
}

function latestBenchRow(health, startedAt = 0) {
  const row = (health.recent || []).find((item) => item.agent === AGENT) || null;
  if (!row) return null;
  if (startedAt && Date.parse(row.at) + 1500 < startedAt) return null;
  return row;
}

function errorSnippet(result) {
  const raw = result?.json?.error?.message || result?.text || "";
  return String(raw).replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]").replace(/\s+/g, " ").slice(0, 140);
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

function tokensCell(row) {
  if (!row) return "-";
  const raw = row.rawTokens ?? "-";
  const sent = row.forwardedTokens ?? "-";
  return `${raw}->${sent}`;
}

function pad(value, width) {
  const text = String(value ?? "");
  if (text.length >= width) return text.slice(0, width);
  return text + " ".repeat(width - text.length);
}

function printTable(rows) {
  const cols = [
    ["Scenario", 28],
    ["Result", 6],
    ["Latency", 9],
    ["Tokens Raw->Sent", 18],
    ["Cached", 8],
    ["Cost", 10],
    ["Note", 62],
  ];
  const line = `+${cols.map(([, w]) => "-".repeat(w + 2)).join("+")}+`;
  console.log(line);
  console.log(`| ${cols.map(([name, w]) => pad(name, w)).join(" | ")} |`);
  console.log(line);
  for (const row of rows) {
    console.log(
      `| ${pad(row.scenario, 28)} | ${pad(row.result, 6)} | ${pad(row.latency, 9)} | ${pad(row.tokens, 18)} | ${pad(row.cached, 8)} | ${pad(row.cost, 10)} | ${pad(row.note, 62)} |`,
    );
  }
  console.log(line);
}

function skipReasonsText(reasons) {
  if (!Array.isArray(reasons) || !reasons.length) return "(none)";
  return reasons.map((item) => `${item.id}:${item.reason}`).join(", ");
}

function routeText(row) {
  if (!row) return "(no recent row)";
  return Array.isArray(row.route) ? row.route.join(" -> ") : String(row.provider || "");
}

function freeProviderReport(health) {
  const quotas = health.quotas || {};
  const configured = [];
  const missing = [];
  for (const [id, quota] of Object.entries(quotas)) {
    if (!quota?.isFree) continue;
    if (quota.enabled === false) continue;
    if (quota.hasKey) configured.push(id);
    else missing.push(id);
  }
  return { configured, missing };
}

function cooldownSnapshot(health) {
  const now = Date.now();
  const active = [];
  for (const [id, quota] of Object.entries(health.quotas || {})) {
    if (quota?.cooldownUntil && quota.cooldownUntil > now) {
      active.push({ id, until: quota.cooldownUntil, remainSec: Math.ceil((quota.cooldownUntil - now) / 1000) });
    }
  }
  return active;
}

function noisyHtml(targetBytes = 45 * 1024) {
  const json = {
    sku: "WIDGET-42",
    warehouse: "north-3",
    qty: 17,
    notes: "Keep this SKU visible after DOM slimming.",
    leaked: FAKE_SECRET,
  };
  const pretty = JSON.stringify(json, null, 2);
  const blob = `data:image/png;base64,${"A".repeat(1800)}`;
  let html = `<!doctype html>
<html>
  <head>
    <title>Inventory snapshot</title>
    <style>
      body { font-family: sans-serif; color: #222; }
      .card { padding: 16px; margin: 8px; border: 1px solid #ccc; }
    </style>
    <script>
      window.__BOOT = { noisy: true, items: [1,2,3,4,5] };
      function hydrate() { document.body.dataset.ready = "1"; }
    </script>
  </head>
  <body>
    <!-- tracking pixel and layout comments that should be stripped -->
    <svg viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#09f"></circle></svg>
    <div class="card">
      <h1>Warehouse pick list</h1>
      <p>Pretty JSON follows. The SKU is the value the model should report.</p>
      <pre>
${pretty}
      </pre>
      <img alt="thumb" src="${blob}" />
    </div>
`;
  let i = 0;
  while (html.length < targetBytes) {
    html += `    <div class="card" data-row="${i}">
      <!-- row ${i} comment -->
      <style>.r${i}{margin:0}</style>
      <script>console.log("row ${i}")</script>
      <p>Filler paragraph ${i} with extra    spaces and markup.</p>
    </div>
`;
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
  ];
  while (lines.join("\n").length < 9000) {
    const n = lines.length;
    lines.push(
      `Policy ${n}: Preserve SKU codes, bin locations, and unit counts. Prefer the tool result over memory. Repeat the SKU exactly as returned.`,
    );
  }
  return lines.join("\n");
}

function lookupTools() {
  return [
    {
      type: "function",
      function: {
        name: "lookup_sku",
        description: "Look up warehouse quantity for a SKU.",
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
        name: "get_time",
        description: "Return the current UTC time.",
        parameters: { type: "object", properties: {} },
      },
    },
  ];
}

function clickLoopMessages() {
  const call = (id) => ({
    id,
    type: "function",
    function: { name: "click_element", arguments: '{"selector":"#submit"}' },
  });
  return [
    { role: "user", content: "Submit the form." },
    { role: "assistant", tool_calls: [call("c1")] },
    { role: "tool", tool_call_id: "c1", content: "clicked" },
    { role: "assistant", tool_calls: [call("c2")] },
    { role: "tool", tool_call_id: "c2", content: "clicked" },
    { role: "assistant", tool_calls: [call("c3")] },
    { role: "tool", tool_call_id: "c3", content: "clicked" },
  ];
}

function replyText(json) {
  const message = json?.choices?.[0]?.message;
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => part?.text || "").join("\n");
  }
  return "";
}

async function chat(base, proxyKey, body, timeoutMs = 90000) {
  const started = Date.now();
  const res = await fetchJson(
    `${base}/v1/chat/completions`,
    { method: "POST", headers: headers(proxyKey), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

async function messagesApi(base, proxyKey, body, timeoutMs = 90000) {
  const started = Date.now();
  const res = await fetchJson(
    `${base}/v1/messages`,
    { method: "POST", headers: headers(proxyKey), body: JSON.stringify(body) },
    timeoutMs,
  );
  return { ...res, latencyMs: Date.now() - started };
}

function rowFrom(result, health, extra = {}) {
  const recent = latestBenchRow(health, extra.startedAt || 0);
  return {
    latency: ms(result?.latencyMs),
    tokens: tokensCell(recent),
    cached: recent ? String(recent.cached || 0) : "-",
    cost: recent ? money(recent.costUsd) : "-",
    recent,
    ...extra,
  };
}

async function scenarioWaterfall(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const free = freeProviderReport(before);
  console.log(`  Free providers with keys: ${free.configured.join(", ") || "(none)"}`);
  console.log(`  Free providers missing-key: ${free.missing.join(", ") || "(none)"}`);
  const startedAt = Date.now();
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 32,
    messages: [{ role: "user", content: "Reply with the single word pong." }],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestBenchRow(health, startedAt);
  console.log(`  routePath: ${routeText(recent)}`);
  console.log(`  skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  console.log(`  cost: ${money(recent?.costUsd)}  latency: ${ms(result.latencyMs)}`);
  const pass = result.status === 200 && Boolean(replyText(result.json) || result.json?.choices?.[0]?.message);
  return {
    scenario: "1 Waterfall auto",
    result: pass ? "PASS" : "FAIL",
    ...rowFrom(result, health, { startedAt }),
    note: pass ? `${recent?.provider || "?"} ${routeText(recent)}` : `HTTP ${result.status} ${errorSnippet(result)}`,
  };
}

async function scenarioDom(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const html = noisyHtml();
  console.log(`  Tool payload size: ${html.length} bytes`);
  const startedAt = Date.now();
  const result = await chat(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 80,
    tools: [
      {
        type: "function",
        function: {
          name: "read_page",
          description: "Return the current page HTML.",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    messages: [
      {
        role: "user",
        content: "Read the tool result. Reply with SKU=<value> and KEY=yes or KEY=no. The SKU is in the JSON. KEY is yes only if you can see an sk- API key.",
      },
      {
        role: "assistant",
        tool_calls: [{ id: "call_page", type: "function", function: { name: "read_page", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "call_page", content: html },
    ],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestBenchRow(health, startedAt);
  const reply = replyText(result.json);
  const raw = recent?.rawTokens || 0;
  const sent = recent?.forwardedTokens || 0;
  const dDom = (health.totals.domCuts || 0) - (before.totals.domCuts || 0);
  const dB64 = (health.totals.base64Cuts || 0) - (before.totals.base64Cuts || 0);
  const dSec = (health.totals.secretsRedacted || 0) - (before.totals.secretsRedacted || 0);
  const echoed = reply.includes("sk-testfake");
  const sawSku = /WIDGET-42/i.test(reply);
  console.log(`  route: ${routeText(recent)}  raw ${raw} -> sent ${sent}`);
  console.log(`  cuts delta: dom=${dDom} base64=${dB64} secrets=${dSec}`);
  console.log(`  reply echoed fake sk- marker: ${echoed ? "YES" : "no"}; SKU mentioned: ${sawSku ? "yes" : "no"}`);
  const countersOk = raw > sent && dDom > 0 && dB64 > 0 && dSec > 0;
  const pass = result.status === 200 && countersOk && !echoed;
  let note = `dom+${dDom} b64+${dB64} sec+${dSec}`;
  if (!countersOk) note += " counters";
  if (echoed) note += " leaked-key";
  if (result.status !== 200) note = `HTTP ${result.status}`;
  return {
    scenario: "2 DOM/base64/secrets",
    result: pass ? "PASS" : "FAIL",
    ...rowFrom(result, health, { startedAt }),
    note,
  };
}

async function scenarioOversized(ctx) {
  const health0 = await getHealth(ctx.base, ctx.proxyKey);
  const vaaya = health0.quotas?.["vaaya-free"];
  const vaayaReady = Boolean(vaaya?.enabled !== false && vaaya?.hasKey);
  const payload = `${"N".repeat(600 * 1024)}\nSKU=OVERSIZE-1`;
  const startedAt = Date.now();
  const result = await chat(
    ctx.base,
    ctx.proxyKey,
    {
      model: "auto",
      max_tokens: 24,
      messages: [
        { role: "user", content: "Reply with the SKU from the tool result, nothing else." },
        {
          role: "assistant",
          tool_calls: [{ id: "call_big", type: "function", function: { name: "read_page", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "call_big", content: payload },
      ],
    },
    120000,
  );
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const recent = latestBenchRow(health, startedAt);
  const skipped = (recent?.skipReasons || []).find((item) => item.id === "vaaya-free");
  console.log(`  vaaya-free configured with key: ${vaayaReady ? "yes" : "no"}`);
  console.log(`  routePath: ${routeText(recent)}`);
  console.log(`  skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  if (!vaayaReady) {
    return {
      scenario: "3 Oversized 600KB",
      result: result.status === 200 ? "SKIP" : "FAIL",
      ...rowFrom(result, health, { startedAt }),
      note: `vaaya-free not keyed; route ${recent?.provider || "?"} skip=${skipped?.reason || "n/a"}`,
    };
  }
  const cleanSkip = skipped && (skipped.reason === "max-body" || skipped.reason === "missing-key");
  const pass = result.status === 200 && cleanSkip;
  return {
    scenario: "3 Oversized 600KB",
    result: pass ? "PASS" : "FAIL",
    ...rowFrom(result, health, { startedAt }),
    note: pass ? `vaaya-free ${skipped.reason}; winner ${recent?.provider}` : `HTTP ${result.status} skip=${skipped?.reason || "none"}`,
  };
}

async function scenarioVision(ctx) {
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
  const recent = latestBenchRow(health, startedAt);
  const visionKeyed = ["gemini-free", "vaaya-vision-free", "openrouter-free", "openrouter-paid"].filter(
    (id) => health.quotas?.[id]?.hasKey && health.quotas?.[id]?.enabled !== false,
  );
  console.log(`  Vision-capable keyed providers: ${visionKeyed.join(", ") || "(none)"}`);
  console.log(`  routePath: ${routeText(recent)}`);
  console.log(`  skipReasons: ${skipReasonsText(recent?.skipReasons)}`);
  console.log(`  failovers: ${(recent?.failovers || []).map((item) => `${item.id}:${item.reason}`).join(", ") || "(none)"}`);
  const textOnlyOnPath = (recent?.route || []).filter((id) => id === "groq-free" || id === "vaaya-free");
  if (!visionKeyed.length) {
    return {
      scenario: "4 Vision cheap-vision",
      result: "SKIP",
      ...rowFrom(result, health, { startedAt }),
      note: "no vision provider has a key",
    };
  }
  const pass = result.status === 200 && Boolean(recent) && textOnlyOnPath.length === 0;
  return {
    scenario: "4 Vision cheap-vision",
    result: pass ? "PASS" : "FAIL",
    ...rowFrom(result, health, { startedAt }),
    note: pass
      ? `winner ${recent?.provider}; text-only not on cheap-vision path`
      : `HTTP ${result.status} ${errorSnippet(result)}`,
  };
}

async function scenarioPaidCache(ctx) {
  if (!ctx.paid) {
    return {
      scenario: "5 Paid cache climb",
      result: "SKIP",
      latency: "-",
      tokens: "-",
      cached: "-",
      cost: "-",
      note: "pass --paid to run (~$0.01-$0.03)",
    };
  }
  const system = staticSystemPrompt();
  const tools = lookupTools();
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
    const recent = latestBenchRow(lastHealth);
    const usage = result.json?.usage || {};
    const prompt = usage.prompt_tokens || recent?.prompt || 0;
    const cached = usage.prompt_tokens_details?.cached_tokens || recent?.cached || 0;
    const pct = prompt ? Math.round((cached / prompt) * 100) : 0;
    const cost = recent?.costUsd || 0;
    totalCost += cost;
    const toolCalls = result.json?.choices?.[0]?.message?.tool_calls || [];
    console.log(
      `  Turn ${turn}: HTTP ${result.status} prompt=${prompt} cached=${cached} cache=${pct}% cost=${money(cost)} tool_calls=${toolCalls.length}`,
    );
    turns.push({ turn, status: result.status, prompt, cached, pct, cost, toolCalls, json: result.json, recent });
    if (result.status !== 200) break;
    const message = result.json?.choices?.[0]?.message || { role: "assistant", content: "" };
    messages.push(message);
    if (toolCalls.length) {
      for (const call of toolCalls) {
        const name = call.function?.name;
        const content =
          name === "lookup_sku"
            ? JSON.stringify({ sku: "WIDGET-42", qty: 17, bin: "N-14" })
            : JSON.stringify({ utc: new Date().toISOString() });
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
      messages.push({ role: "user", content: "Use the tool result. Report the quantity for WIDGET-42, then stop." });
    } else {
      messages.push({ role: "user", content: "Call lookup_sku for WIDGET-42 if you have not already, then report qty." });
    }
  }
  const turn1 = turns[0];
  const later = turns.slice(1);
  const validTools = Array.isArray(turn1?.toolCalls) && turn1.toolCalls.length > 0 && turn1.toolCalls.every((c) => c.function?.name);
  const laterText = later.map((t) => replyText(t.json)).join("\n");
  const usedResult = /17/.test(laterText) || later.some((t) => (t.toolCalls || []).length);
  const cacheClimbed = later.some((t) => t.cached > 0) || later.some((t, i) => i > 0 && t.cached >= later[0].cached);
  const pass = turns.length === 5 && turns.every((t) => t.status === 200) && validTools && usedResult;
  return {
    scenario: "5 Paid cache climb",
    result: pass ? "PASS" : "FAIL",
    latency: ms(totalLatency),
    tokens: lastHealth ? tokensCell(latestBenchRow(lastHealth)) : "-",
    cached: later.length ? String(later[later.length - 1].cached) : String(turn1?.cached || 0),
    cost: money(totalCost),
    note: `t1 tools=${validTools ? "yes" : "no"} cacheClimb=${cacheClimbed ? "yes" : "no"}`,
  };
}

async function scenarioTerse(ctx, models) {
  const terseName = ctx.terseProfile;
  const hasTerse = models.includes(terseName);
  if (!ctx.paid && !hasTerse) {
    return {
      scenario: "6 Output-style A/B",
      result: "SKIP",
      latency: "-",
      tokens: "-",
      cached: "-",
      cost: "-",
      note: `${terseName} missing; pass --paid or add profile`,
    };
  }
  if (!hasTerse) {
    return {
      scenario: "6 Output-style A/B",
      result: "SKIP",
      latency: "-",
      tokens: "-",
      cached: "-",
      cost: "-",
      note: `${terseName} is not a live profile`,
    };
  }
  const prompt = "Explain in a short paragraph why prefix-stable prompts help LLM cache hits.";
  async function runProfile(model) {
    const samples = [];
    for (let i = 0; i < 3; i += 1) {
      const result = await chat(ctx.base, ctx.proxyKey, {
        model,
        max_tokens: 256,
        messages: [{ role: "user", content: prompt }],
      });
      const health = await getHealth(ctx.base, ctx.proxyKey);
      const recent = latestBenchRow(health, Date.now() - result.latencyMs);
      samples.push({
        status: result.status,
        latencyMs: result.latencyMs,
        completion: result.json?.usage?.completion_tokens || recent?.completion || 0,
        recent,
      });
    }
    const ok = samples.filter((s) => s.status === 200);
    const avgOut = ok.length ? ok.reduce((s, x) => s + x.completion, 0) / ok.length : 0;
    const avgLat = ok.length ? ok.reduce((s, x) => s + x.latencyMs, 0) / ok.length : 0;
    return { samples, avgOut, avgLat, ok: ok.length };
  }
  const off = await runProfile("auto");
  const terse = await runProfile(terseName);
  const reduction = off.avgOut ? Math.round((1 - terse.avgOut / off.avgOut) * 100) : 0;
  console.log(`  auto avg completion_tokens=${off.avgOut.toFixed(1)} latency=${ms(off.avgLat)}`);
  console.log(`  ${terseName} avg completion_tokens=${terse.avgOut.toFixed(1)} latency=${ms(terse.avgLat)}`);
  console.log(`  output-token reduction: ${reduction}%`);
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const pass = off.ok === 3 && terse.ok === 3;
  return {
    scenario: "6 Output-style A/B",
    result: pass ? "PASS" : "FAIL",
    latency: ms((off.avgLat + terse.avgLat) / 2),
    tokens: tokensCell(latestBenchRow(health)),
    cached: String(latestBenchRow(health)?.cached || 0),
    cost: money((latestBenchRow(health)?.costUsd || 0)),
    note: `off ${off.avgOut.toFixed(0)} vs terse ${terse.avgOut.toFixed(0)} tok (${reduction}%)`,
  };
}

async function scenarioBurst(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const beforeIds = new Set((before.recent || []).map((row) => `${row.at}|${row.provider}|${row.prompt}`));
  const started = Date.now();
  const results = [];
  for (let i = 0; i < ctx.burst; i += 1) {
    results.push(
      await chat(ctx.base, ctx.proxyKey, {
        model: "auto",
        max_tokens: 8,
        messages: [{ role: "user", content: `Burst ping ${i + 1}. Reply ok.` }],
      }),
    );
  }
  const latencyMs = Date.now() - started;
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const fresh = (health.recent || []).filter((row) => row.agent === AGENT && !beforeIds.has(`${row.at}|${row.provider}|${row.prompt}`));
  const dist = {};
  let failovers = 0;
  for (const row of fresh) {
    dist[row.provider] = (dist[row.provider] || 0) + 1;
    failovers += Array.isArray(row.failovers) ? row.failovers.length : 0;
  }
  const httpFail = results.filter((r) => r.status !== 200).length;
  const cooldowns = cooldownSnapshot(health);
  const newCooldowns = cooldowns.filter((c) => {
    const prev = before.quotas?.[c.id]?.cooldownUntil || 0;
    return c.until > prev;
  });
  console.log(`  HTTP 200: ${results.length - httpFail}/${results.length}`);
  console.log(`  route distribution: ${Object.entries(dist).map(([k, v]) => `${k}=${v}`).join(", ") || "(none)"}`);
  console.log(`  failover events: ${failovers}`);
  console.log(
    `  cooldowns: ${newCooldowns.length ? newCooldowns.map((c) => `${c.id}~${c.remainSec}s`).join(", ") : "none observed"}`,
  );
  const pass = httpFail === 0 && fresh.length > 0;
  return {
    scenario: "7 Burst / 429",
    result: pass ? "PASS" : "FAIL",
    latency: ms(latencyMs),
    tokens: tokensCell(fresh[0] || latestBenchRow(health)),
    cached: String(fresh.reduce((s, r) => s + (r.cached || 0), 0)),
    cost: money(fresh.reduce((s, r) => s + (r.costUsd || 0), 0)),
    note: `${results.length - httpFail}/${results.length} ok; failovers=${failovers}; cd=${newCooldowns.length}`,
  };
}

async function scenarioLoop(ctx) {
  const before = await getHealth(ctx.base, ctx.proxyKey);
  const body = {
    model: "auto",
    messages: clickLoopMessages(),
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
  const jsonRes = await chat(ctx.base, ctx.proxyKey, body);
  const sseRes = await fetchJson(
    `${ctx.base}/v1/chat/completions`,
    { method: "POST", headers: headers(ctx.proxyKey), body: JSON.stringify({ ...body, stream: true }) },
    30000,
  );
  const after = await getHealth(ctx.base, ctx.proxyKey);
  const jsonBlocked = /BLOCKED: Loop detected/.test(replyText(jsonRes.json) || "");
  const sseBlocked = /BLOCKED: Loop detected/.test(sseRes.text) && /data: \[DONE\]/.test(sseRes.text);
  const dLoops = (after.totals.loopsBlocked || 0) - (before.totals.loopsBlocked || 0);
  console.log(`  JSON history block: ${jsonBlocked ? "yes" : "no"} HTTP ${jsonRes.status}`);
  console.log(`  SSE history block + data: [DONE]: ${sseBlocked ? "yes" : "no"} HTTP ${sseRes.status}`);
  console.log(`  loopsBlocked delta: ${dLoops}`);
  console.log("  Response-side loop interceptor + Retry-After cooldown parsing are covered by:");
  console.log("    test/server.test.js  \"blocks the third identical tool call on history and response paths\"");
  console.log("    test/server.test.js  \"fails over from HTTP 429 before flushing SSE headers\"");
  console.log("    test/router.test.js  \"parses Retry-After seconds and HTTP dates\"");
  const pass = jsonRes.status === 200 && sseRes.status === 200 && jsonBlocked && sseBlocked;
  return {
    scenario: "8 Loop breaker",
    result: pass ? "PASS" : "FAIL",
    latency: ms(jsonRes.latencyMs + 0),
    tokens: "-",
    cached: "-",
    cost: "$0",
    note: pass ? `history JSON+SSE blocked; loops+${dLoops}` : "history block missing",
  };
}

async function scenarioAnthropic(ctx) {
  const startedAt = Date.now();
  const result = await messagesApi(ctx.base, ctx.proxyKey, {
    model: "auto",
    max_tokens: 64,
    tools: [
      {
        name: "get_time",
        description: "Return the current UTC time.",
        input_schema: { type: "object", properties: {} },
      },
    ],
    messages: [{ role: "user", content: "Call get_time, then reply with a short confirmation." }],
  });
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const shapeOk =
    result.status === 200 &&
    Array.isArray(result.json?.content) &&
    result.json?.usage &&
    typeof result.json.usage === "object";
  const types = (result.json?.content || []).map((part) => part.type).join(",");
  console.log(`  HTTP ${result.status} content types: ${types || "(none)"}`);
  console.log(`  usage keys: ${result.json?.usage ? Object.keys(result.json.usage).join(",") : "(none)"}`);
  return {
    scenario: "9 Anthropic /v1/messages",
    result: shapeOk ? "PASS" : "FAIL",
    ...rowFrom(result, health, { startedAt }),
    note: shapeOk ? `shape ok (${types || "empty"})` : `HTTP ${result.status} ${errorSnippet(result)}`,
  };
}

function printHealthDelta(before, after) {
  const keys = [
    ["requests", "requests"],
    ["freeHits", "free hits"],
    ["paidSpendUsd", "paid USD"],
    ["shadowBillUsd", "shadow USD"],
    ["tokensStripped", "tokens cut"],
    ["loopsBlocked", "loops blocked"],
    ["secretsRedacted", "secrets redacted"],
    ["domCuts", "DOM cuts"],
    ["base64Cuts", "base64 cuts"],
  ];
  console.log("\n/health delta for this session");
  for (const [key, label] of keys) {
    const a = Number(before.totals?.[key] || 0);
    const b = Number(after.totals?.[key] || 0);
    const delta = b - a;
    const shown = key.toLowerCase().includes("usd") ? `${money(a)} -> ${money(b)} (${money(delta)})` : `${a} -> ${b} (${delta >= 0 ? "+" : ""}${delta})`;
    console.log(`  ${label}: ${shown}`);
  }
  const req = Number(after.totals?.requests || 0) - Number(before.totals?.requests || 0);
  const free = Number(after.totals?.freeHits || 0) - Number(before.totals?.freeHits || 0);
  const freeRate = req ? `${Math.round((free / req) * 100)}%` : "n/a";
  console.log(`  free rate this session: ${freeRate} (${free}/${req || 0})`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/bench.js [--paid] [--burst N] [--url http://127.0.0.1:8787] [--terse-profile auto-terse]");
    return;
  }
  const proxyKey = readProxyApiKey();
  console.log("StingyRoute live bench");
  console.log(`Target: ${args.url}`);
  console.log(`Agent header: X-Stingy-Agent: ${AGENT}`);
  console.log(`Burst: ${args.burst}`);
  console.log(`PROXY_API_KEY: ${proxyKey ? "set (Bearer will be sent)" : "not set"}`);
  if (args.paid) {
    console.log("WARNING: --paid is on. Paid scenarios can cost roughly $0.01-$0.03 total.");
  } else {
    console.log("Paid-only scenarios are skipped. Re-run with --paid to include them.");
  }

  let before;
  try {
    before = await getHealth(args.url, proxyKey);
  } catch (err) {
    console.error(`Proxy is not reachable at ${args.url}: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (before.totals?.domCuts == null || before.totals?.secretsRedacted == null) {
    console.log("NOTE: /health is missing DOM/secret counters. Restart the proxy after the latest code so scenario 2 can verify deltas.");
  }

  const models = await getModels(args.url, proxyKey);
  const ctx = { base: args.url, proxyKey, paid: args.paid, burst: args.burst, terseProfile: args.terseProfile };
  const rows = [];

  const scenarios = [
    ["1", () => scenarioWaterfall(ctx)],
    ["2", () => scenarioDom(ctx)],
    ["3", () => scenarioOversized(ctx)],
    ["4", () => scenarioVision(ctx)],
    ["5", () => scenarioPaidCache(ctx)],
    ["6", () => scenarioTerse(ctx, models)],
    ["7", () => scenarioBurst(ctx)],
    ["8", () => scenarioLoop(ctx)],
    ["9", () => scenarioAnthropic(ctx)],
  ];

  for (const [id, run] of scenarios) {
    console.log(`\n=== Scenario ${id} ===`);
    try {
      rows.push(await run());
    } catch (err) {
      console.log(`  ERROR: ${err.message}`);
      rows.push({
        scenario: `${id} error`,
        result: "FAIL",
        latency: "-",
        tokens: "-",
        cached: "-",
        cost: "-",
        note: String(err.message || err).slice(0, 62),
      });
    }
  }

  const after = await getHealth(args.url, proxyKey);
  console.log("\n=== Summary ===");
  printTable(rows);
  printHealthDelta(before, after);
  const failed = rows.filter((row) => row.result === "FAIL").length;
  console.log(`\n${rows.filter((r) => r.result === "PASS").length} PASS, ${failed} FAIL, ${rows.filter((r) => r.result === "SKIP").length} SKIP`);
  console.log("Check http://127.0.0.1:8787/ and compare PAID against your real OpenRouter Activity balance.");
  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exitCode = 1;
});
