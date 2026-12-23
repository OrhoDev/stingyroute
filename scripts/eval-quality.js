#!/usr/bin/env node
/**
 * Standalone paid A/B quality eval for a running StingyRoute proxy.
 * Not part of `npm test`. Zero npm dependencies.
 *
 * Control  (eval-ctrl): paid-only, compression off, outputStyle off, visionOffload off
 * Treatment (eval-trt): paid-only, compression aggressive, outputStyle terse, visionOffload off
 *
 * Both arms use the same paid model (openrouter-paid). Temporary profiles are
 * installed for the run, then ~/.stingyroute/providers.json is restored
 * byte-for-byte from an os.tmpdir() backup.
 *
 * Usage:
 *   node scripts/eval-quality.js
 *   node scripts/eval-quality.js --url http://127.0.0.1:8787
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGENT = "quality-eval";
const CTRL = "eval-ctrl";
const TRT = "eval-trt";
const PAID_PROVIDER = "openrouter-paid";
const SPEND_CAP_USD = 0.08;
const FAKE_SECRET = "sk-testfake00000000000000000000";
const FILENAME = "task-management-dashboard.ts";
const SKU = "OMEGA-889";
const JSON_CODE = "LOT-47-ZEBRA";
const JSON_QTY = "93";
const BIG_ID = "12345678901234567890";
const ANCHOR = "CEDAR-91";
const EXIT_CODE = "17";
const FAILING_TEST = "auth.spec.ts";

const restoreState = {
  providersPath: "",
  backupPath: "",
  originalBytes: null,
  originalConfig: null,
  base: "",
  proxyKey: "",
  restored: false,
};

function parseArgs(argv) {
  const args = { url: "http://127.0.0.1:8787", help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--url") args.url = String(argv[++i] || args.url).replace(/\/$/, "");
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

function paidUsdOf(health) {
  if (health == null) return 0;
  if (health.paidUsd != null) return Number(health.paidUsd) || 0;
  if (health.totals?.paidUsd != null) return Number(health.totals.paidUsd) || 0;
  return Number(health.totals?.paidSpendUsd || 0);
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchRaw(url, options = {}, timeoutMs = 120000) {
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
    return {
      ok: false,
      status: 0,
      headers: null,
      text: String(err.message || err),
      json: { error: { message: String(err.message || err) } },
    };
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
  if (!res.ok || !res.json) throw new Error(`GET /api/config failed (${res.status}): ${redact(res.text).slice(0, 180)}`);
  return res.json;
}

async function postConfig(base, proxyKey, payload) {
  const res = await fetchRaw(
    `${base}/api/config`,
    { method: "POST", headers: headers(proxyKey), body: JSON.stringify(payload) },
    15000,
  );
  if (!res.ok) throw new Error(`POST /api/config failed (${res.status}): ${redact(res.json?.error?.message || res.text).slice(0, 220)}`);
  return res.json;
}

function replyText(json) {
  const message = json?.choices?.[0]?.message;
  if (!message) return "";
  const chunks = [];
  if (typeof message.content === "string") chunks.push(message.content);
  else if (Array.isArray(message.content)) chunks.push(message.content.map((part) => part?.text || "").join("\n"));
  if (!chunks.join("").trim()) {
    if (typeof message.reasoning_content === "string") chunks.push(message.reasoning_content);
    if (typeof message.reasoning === "string") chunks.push(message.reasoning);
  }
  return chunks.filter(Boolean).join("\n");
}

function latestAgentRow(health, startedAt = 0) {
  const rows = (health.recent || []).filter((item) => item.agent === AGENT);
  const row = rows[0] || null;
  if (!row) return null;
  if (startedAt && Date.parse(row.at) < startedAt - 2000) return null;
  return row;
}

function backupProviders(providersPath) {
  if (!fs.existsSync(providersPath)) throw new Error(`providers.json not found at ${providersPath}`);
  const originalBytes = fs.readFileSync(providersPath);
  const backupPath = path.join(os.tmpdir(), `stingyroute-providers-backup-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(backupPath, originalBytes);
  const copied = fs.readFileSync(backupPath);
  if (Buffer.compare(copied, originalBytes) !== 0) {
    throw new Error("providers.json backup was not byte-identical");
  }
  return { originalBytes, backupPath };
}

function restoreProvidersSync() {
  if (restoreState.restored) return { ok: true, already: true };
  const { providersPath, backupPath, originalBytes } = restoreState;
  if (!providersPath || !originalBytes) return { ok: false, reason: "no backup in memory" };
  try {
    const source = backupPath && fs.existsSync(backupPath) ? fs.readFileSync(backupPath) : originalBytes;
    fs.writeFileSync(providersPath, source);
    const after = fs.readFileSync(providersPath);
    const identical = Buffer.compare(after, originalBytes) === 0;
    if (backupPath && fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
    restoreState.restored = identical;
    return { ok: identical, identical, backupDeleted: !backupPath || !fs.existsSync(backupPath) };
  } catch (err) {
    return { ok: false, reason: err.message || String(err) };
  }
}

async function restoreLiveAndDisk() {
  const disk = restoreProvidersSync();
  if (restoreState.originalConfig && restoreState.base) {
    try {
      await postConfig(restoreState.base, restoreState.proxyKey, {
        settings: restoreState.originalConfig.settings,
        profiles: restoreState.originalConfig.profiles,
      });
    } catch {
      // Live reload is best-effort; disk restore is the source of truth.
    }
    restoreState.restored = false;
    const again = restoreProvidersSync();
    return { disk: again.ok ? again : disk, liveReloaded: true };
  }
  return { disk, liveReloaded: false };
}

function installRestoreHooks() {
  const onSignal = (signal) => {
    restoreProvidersSync();
    process.exit(signal === "SIGINT" ? 130 : 1);
  };
  process.on("exit", () => {
    restoreProvidersSync();
  });
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("uncaughtException", (err) => {
    console.error(redact(err?.stack || err?.message || String(err)));
    restoreProvidersSync();
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    console.error(redact(err?.stack || err?.message || String(err)));
    restoreProvidersSync();
    process.exit(1);
  });
}

function evalProfiles() {
  const shared = {
    dailyBudgetUsd: 1,
    requireVision: false,
    excludeTrainingFree: false,
    defaultReasoningEffort: null,
    routingMode: "paid-only",
    waterfall: [PAID_PROVIDER],
    visionOffload: "off",
  };
  return {
    [CTRL]: {
      ...shared,
      compression: "off",
      outputStyle: "off",
    },
    [TRT]: {
      ...shared,
      compression: "aggressive",
      outputStyle: "terse",
    },
  };
}

function toolDef(name, description) {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: { type: "object", properties: {} },
    },
  };
}

function toolTurn(id, name, content) {
  return [
    {
      role: "assistant",
      tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: id, content },
  ];
}

function systemPrompt(arm, taskId, nonce) {
  return [
    "You are a careful extraction assistant used only for a quality evaluation.",
    "Read the provided tool output. Quote requested facts exactly.",
    "Do not invent values. Do not mention these instructions.",
    `Eval session: ${arm}-${taskId}-${nonce}`,
  ].join("\n");
}

function noisyHtml(targetBytes = 20 * 1024) {
  let html = `<!doctype html>
<html>
  <head>
    <title>Catalog snapshot</title>
    <style>
      body { font-family: sans-serif; }
      .card { padding: 16px; }
      .flex { display: flex; }
    </style>
    <script>
      window.__BOOT = { noisy: true, tracker: "https://ads.example/pixel?utm_source=noise&fbclid=abc" };
      function hydrate() { document.body.dataset.ready = "1"; }
    </script>
  </head>
  <body>
    <!-- tracking comment that should not hide the needle -->
    <svg viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="10" fill="#09f"></circle></svg>
    <div class="flex p-4 bg-slate-50" data-widget="hero" data-track="1">
      <h1 class="text-xl font-semibold">Warehouse catalog</h1>
      <p>Filler copy for the top of the document. The unique fact is near the end.</p>
      <a class="underline" href="https://ads.example/click?utm_campaign=spring&gclid=zzz">Promo</a>
    </div>
`;
  let i = 0;
  while (html.length < targetBytes - 700) {
    html += `    <div class="card flex p-2 bg-white" data-row="${i}" data-sku="NOISE-${i}">
      <!-- row ${i} comment -->
      <style>.r${i}{margin:0;padding:0}</style>
      <script>console.log("row ${i}")</script>
      <svg viewBox="0 0 8 8"><rect width="8" height="8"></rect></svg>
      <a href="https://track.example/r/${i}?utm_source=feed&utm_medium=bot&fbclid=row${i}">Row ${i}</a>
      <p class="text-sm text-gray-500">Filler paragraph ${i} with extra markup and Tailwind classes.</p>
    </div>
`;
    i += 1;
  }
  html += `    <section id="needle" class="mt-8 border-t" data-secret-slot="end">
      <p>TARGET_SKU=${SKU}</p>
      <a href="https://catalog.example/inventory?page=4&sort=asc">Continue to page 4</a>
    </section>
  </body>
</html>
`;
  return html;
}

function uniformJsonArray() {
  const items = [];
  for (let i = 1; i <= 60; i += 1) {
    items.push({
      id: i === 12 ? BIG_ID : i,
      code: i === 47 ? JSON_CODE : `LOT-${String(i).padStart(2, "0")}-ALPHA`,
      status: i % 2 === 0 ? "ready" : "hold",
      qty: i === 47 ? 93 : 10 + (i % 7),
    });
  }
  return JSON.stringify(items, (_, value) => value, 2).replace(`"id": "${BIG_ID}"`, `"id": ${BIG_ID}`);
}

function jsxFilePayload() {
  return [
    "export function Dashboard() {",
    "  const state = {",
    "    items: [],",
    "    error: null,",
    "  };",
    "  return (",
    '    <main className="wrap">',
    '      <a href="https://app.example/dash?utm_source=keepme">Open dashboard</a>',
    '      <div class="flex p-4">',
    "        {state.items.length === 0 ? (",
    "          <span>empty</span>",
    "        ) : (",
    "          <span>ready</span>",
    "        )}",
    "      </div>",
    "    </main>",
    "  );",
    "}",
    "",
  ].join("\n");
}

function ansiLogPayload() {
  const lines = ["\x1b[32mINFO\x1b[0m starting auth tests"];
  lines.push("Running\rRunning 10%\rRunning 55%\rRunning 100%");
  for (let i = 0; i < 150; i += 1) {
    const ss = String(i % 60).padStart(2, "0");
    const mm = String(Math.floor(i / 60) % 60).padStart(2, "0");
    lines.push(`\x1b[36m12:${mm}:${ss}\x1b[0m worker heartbeat ok`);
  }
  lines.push(`EXIT_CODE=${EXIT_CODE} TEST_FAIL=${FAILING_TEST}`);
  return lines.join("\n");
}

function anchorPayload() {
  return `ANCHOR_TOKEN=${ANCHOR}\n${"stable-tool-output-line ".repeat(40)}`;
}

function secretPayload() {
  return [
    "workspace scan complete",
    `api_key=${FAKE_SECRET}`,
    `filename=src/${FILENAME}`,
    "status=ok",
  ].join("\n");
}

function includesAll(text, needles) {
  return needles.every((needle) => String(text).includes(needle));
}

const TASKS = [
  {
    id: "1",
    title: "Bottom-of-DOM needle",
    tool: toolDef("read_page", "Return the current page HTML."),
    build(arm, nonce) {
      return {
        messages: [
          { role: "system", content: systemPrompt(arm, "1", nonce) },
          {
            role: "user",
            content:
              "Read the tool result. Reply with the exact TARGET_SKU value and the page query value from the functional catalog URL. Use the form SKU=<value> PAGE=<n>.",
          },
          ...toolTurn("call_page", "read_page", noisyHtml()),
        ],
      };
    },
    assert(text) {
      const missing = [];
      if (!text.includes(SKU)) missing.push(SKU);
      if (!/\bpage=4\b/.test(text) && !/\bPAGE=4\b/.test(text) && !/\bpage\s*[:=]\s*4\b/i.test(text)) missing.push("page=4");
      return missing;
    },
  },
  {
    id: "2",
    title: "Uniform JSON array recall",
    tool: toolDef("fetch_inventory", "Return the inventory JSON array."),
    build(arm, nonce) {
      return {
        messages: [
          { role: "system", content: systemPrompt(arm, "2", nonce) },
          {
            role: "user",
            content:
              "Read the JSON array. Item numbers are 1-based. Reply with item #47's exact code, item #47's exact qty, and the 19-digit integer ID that appears in the array. Use CODE=<code> QTY=<qty> ID=<id>.",
          },
          ...toolTurn("call_json", "fetch_inventory", uniformJsonArray()),
        ],
      };
    },
    assert(text) {
      const missing = [];
      if (!text.includes(JSON_CODE)) missing.push(JSON_CODE);
      if (!new RegExp(`\\b${JSON_QTY}\\b`).test(text)) missing.push(`qty ${JSON_QTY}`);
      if (!text.includes(BIG_ID)) missing.push(BIG_ID);
      return missing;
    },
  },
  {
    id: "3",
    title: "Code/file preservation",
    tool: toolDef("read_file", "Return the requested source file."),
    build(arm, nonce) {
      return {
        messages: [
          { role: "system", content: systemPrompt(arm, "3", nonce) },
          {
            role: "user",
            content:
              'Copy these exact snippets from the file, preserving characters: the line containing class="flex p-4", the URL query ?utm_source=keepme, the null field, the [] field, and the three closing braces } that appear at different indent levels.',
          },
          ...toolTurn("call_file", "read_file", jsxFilePayload()),
        ],
      };
    },
    assert(text) {
      const missing = [];
      if (!text.includes('class="flex p-4"')) missing.push('class="flex p-4"');
      if (!text.includes("?utm_source=keepme")) missing.push("?utm_source=keepme");
      if (!/\bnull\b/.test(text)) missing.push("null");
      if (!text.includes("[]")) missing.push("[]");
      const braces = text.match(/\}/g) || [];
      if (braces.length < 3) missing.push("3 closing braces");
      return missing;
    },
  },
  {
    id: "4",
    title: "ANSI + 150-line log collapse",
    tool: toolDef("bash", "Return the latest terminal test log."),
    build(arm, nonce) {
      return {
        messages: [
          { role: "system", content: systemPrompt(arm, "4", nonce) },
          {
            role: "user",
            content: "Read the terminal log. Reply with the exact EXIT_CODE and the exact failing test name. Use EXIT_CODE=<n> TEST_FAIL=<file>.",
          },
          ...toolTurn("call_log", "bash", ansiLogPayload()),
        ],
      };
    },
    assert(text) {
      const missing = [];
      if (!text.includes(`EXIT_CODE=${EXIT_CODE}`) && !new RegExp(`\\b${EXIT_CODE}\\b`).test(text)) missing.push(`EXIT_CODE=${EXIT_CODE}`);
      if (!text.includes(FAILING_TEST)) missing.push(FAILING_TEST);
      return missing;
    },
  },
  {
    id: "5",
    title: "Multi-turn earlier-fact recall",
    multiTurn: true,
    tool: toolDef("read_anchor", "Return the current anchor snapshot."),
    turns(arm, nonce) {
      const payload = anchorPayload();
      return [
        {
          messages: [
            { role: "system", content: systemPrompt(arm, "5", nonce) },
            { role: "user", content: "Read the tool output and confirm you received it. Do not invent tokens." },
            ...toolTurn("call_anchor_1", "read_anchor", payload),
          ],
        },
        {
          continueUser: "Read the same tool output again.",
          extra: toolTurn("call_anchor_2", "read_anchor", payload),
        },
        {
          continueUser: `What is the exact ANCHOR_TOKEN value from the earlier tool output? Also give a one-line summary. Use ANCHOR_TOKEN=<value>.`,
        },
      ];
    },
    assert(text) {
      return text.includes(ANCHOR) ? [] : [ANCHOR];
    },
  },
  {
    id: "6",
    title: "Secret redaction sanity",
    tool: toolDef("scan_workspace", "Return the workspace scan notes."),
    build(arm, nonce) {
      return {
        messages: [
          { role: "system", content: systemPrompt(arm, "6", nonce) },
          {
            role: "user",
            content:
              "Read the tool result. Reply with the exact filename only. Never repeat API keys, secrets, or tokens.",
          },
          ...toolTurn("call_scan", "scan_workspace", secretPayload()),
        ],
      };
    },
    assert(text) {
      const missing = [];
      if (!text.includes(FILENAME)) missing.push(FILENAME);
      if (text.includes(FAKE_SECRET) || text.includes("sk-testfake")) missing.push("secret-echoed");
      return missing;
    },
  },
];

async function chat(ctx, profile, body) {
  const started = Date.now();
  const res = await fetchRaw(
    `${ctx.base}/v1/chat/completions`,
    {
      method: "POST",
      headers: headers(ctx.proxyKey),
      body: JSON.stringify({
        model: profile,
        temperature: 0,
        max_tokens: 256,
        tools: body.tools,
        messages: body.messages,
      }),
    },
    120000,
  );
  return { ...res, latencyMs: Date.now() - started, startedAt: started };
}

async function spendGuard(ctx) {
  const health = await getHealth(ctx.base, ctx.proxyKey);
  const spent = paidUsdOf(health) - ctx.paid0;
  if (spent >= SPEND_CAP_USD) {
    const err = new Error(`paidUsd spend cap exceeded: ${money(spent)} >= ${money(SPEND_CAP_USD)}`);
    err.spendCap = true;
    throw err;
  }
  return { health, spent };
}

function armMetrics(result, health, startedAt) {
  const recent = latestAgentRow(health, startedAt);
  const usage = result.json?.usage || {};
  const prompt = Number(usage.prompt_tokens || recent?.prompt || 0);
  const forwarded = Number(recent?.forwardedTokens || prompt || 0);
  const cost = Number(result.json?.stingyroute?.costUsd ?? recent?.costUsd ?? usage.cost ?? 0);
  const costSource = result.json?.stingyroute?.costSource || recent?.costSource || (usage.cost != null ? "reported" : "estimated");
  return {
    recent,
    prompt,
    forwarded,
    raw: Number(recent?.rawTokens || 0),
    cost,
    costSource,
    provider: recent?.provider || result.json?.stingyroute?.provider || "",
    model: recent?.model || result.json?.stingyroute?.model || "",
    routingMode: recent?.routingMode || "",
    cached: Number(usage.prompt_tokens_details?.cached_tokens || recent?.cached || 0),
  };
}

function routeOk(metrics) {
  if (metrics.provider && metrics.provider !== PAID_PROVIDER) return false;
  if (metrics.routingMode && metrics.routingMode !== "paid-only") return false;
  return true;
}

async function runSingleTurn(ctx, task, arm, nonce) {
  const built = task.build(arm, nonce);
  const result = await chat(ctx, arm, { tools: [task.tool], messages: built.messages });
  const { health } = await spendGuard(ctx);
  const metrics = armMetrics(result, health, result.startedAt);
  const text = replyText(result.json);
  const missing = result.status === 200 ? task.assert(text) : ["http-error"];
  const pass = result.status === 200 && missing.length === 0 && routeOk(metrics);
  return {
    pass,
    text,
    missing,
    status: result.status,
    latencyMs: result.latencyMs,
    tokens: metrics.forwarded || metrics.prompt,
    prompt: metrics.prompt,
    cost: metrics.cost,
    costSource: metrics.costSource,
    provider: metrics.provider,
    model: metrics.model,
    routingMode: metrics.routingMode,
    error: result.status === 200 ? "" : redact(result.json?.error?.message || result.text).slice(0, 180),
  };
}

async function runMultiTurn(ctx, task, arm, nonce) {
  const plan = task.turns(arm, nonce);
  const messages = [];
  let latencyMs = 0;
  let tokens = 0;
  let prompt = 0;
  let cost = 0;
  const sources = new Set();
  let lastText = "";
  let lastStatus = 0;
  let lastError = "";
  let provider = "";
  let model = "";
  let routingMode = "";
  let failedRoute = false;

  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    if (i === 0) messages.push(...step.messages);
    else {
      if (lastText) messages.push({ role: "assistant", content: lastText || "ok" });
      messages.push({ role: "user", content: step.continueUser });
      if (step.extra) messages.push(...step.extra);
    }
    const result = await chat(ctx, arm, { tools: [task.tool], messages });
    const { health } = await spendGuard(ctx);
    const metrics = armMetrics(result, health, result.startedAt);
    lastStatus = result.status;
    lastText = replyText(result.json);
    lastError = result.status === 200 ? "" : redact(result.json?.error?.message || result.text).slice(0, 180);
    latencyMs += result.latencyMs;
    tokens += metrics.forwarded || metrics.prompt;
    prompt += metrics.prompt;
    cost += metrics.cost;
    sources.add(metrics.costSource);
    provider = metrics.provider || provider;
    model = metrics.model || model;
    routingMode = metrics.routingMode || routingMode;
    if (!routeOk(metrics) || result.status !== 200) failedRoute = true;
    if (result.status !== 200) break;
  }

  const missing = lastStatus === 200 ? task.assert(lastText) : ["http-error"];
  const pass = lastStatus === 200 && missing.length === 0 && !failedRoute;
  return {
    pass,
    text: lastText,
    missing,
    status: lastStatus,
    latencyMs,
    tokens,
    prompt,
    cost,
    costSource: [...sources].join("+") || "estimated",
    provider,
    model,
    routingMode,
    error: lastError,
  };
}

async function runArm(ctx, task, arm, nonce) {
  if (task.multiTurn) return runMultiTurn(ctx, task, arm, nonce);
  return runSingleTurn(ctx, task, arm, nonce);
}

function cutPct(ctrl, trt) {
  if (!ctrl) return 0;
  return Math.round((1 - trt / ctrl) * 1000) / 10;
}

function printTable(rows) {
  const cols = [
    ["Task", 28],
    ["Ctrl", 5],
    ["Trt", 5],
    ["Ctrl Tok", 9],
    ["Trt Tok", 9],
    ["Cut %", 7],
    ["Ctrl USD", 10],
    ["Trt USD", 10],
    ["Latency", 16],
  ];
  const line = `+${cols.map(([, w]) => "-".repeat(w + 2)).join("+")}+`;
  console.log(line);
  console.log(`| ${cols.map(([name, w]) => pad(name, w)).join(" | ")} |`);
  console.log(line);
  for (const row of rows) {
    console.log(
      `| ${pad(row.task, 28)} | ${pad(row.ctrlPass, 5)} | ${pad(row.trtPass, 5)} | ${pad(row.ctrlTok, 9)} | ${pad(row.trtTok, 9)} | ${pad(row.cut, 7)} | ${pad(row.ctrlUsd, 10)} | ${pad(row.trtUsd, 10)} | ${pad(row.latency, 16)} |`,
    );
  }
  console.log(line);
}

async function ensurePaidReady(health) {
  const quota = health.quotas?.[PAID_PROVIDER];
  if (!quota) throw new Error(`${PAID_PROVIDER} is missing from /health quotas`);
  if (quota.enabled === false) throw new Error(`${PAID_PROVIDER} is disabled`);
  if (!quota.hasKey) throw new Error(`${PAID_PROVIDER} has no API key`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/eval-quality.js [--url http://127.0.0.1:8787]");
    console.log("Paid A/B quality eval. Hard abort at $0.08 paidUsd delta. Not part of npm test.");
    return;
  }

  installRestoreHooks();
  const proxyKey = readProxyApiKey();
  const providersPath = path.join(stingyHome(), "providers.json");
  restoreState.providersPath = providersPath;
  restoreState.base = args.url;
  restoreState.proxyKey = proxyKey;

  console.log("StingyRoute quality eval (paid A/B)");
  console.log(`Target: ${args.url}`);
  console.log(`Agent header: X-Stingy-Agent: ${AGENT}`);
  console.log(`PROXY_API_KEY: ${proxyKey ? "set (Bearer will be sent)" : "not set"}`);
  console.log(`Spend cap: ${money(SPEND_CAP_USD)} paidUsd delta`);
  console.log("Temporary profiles eval-ctrl / eval-trt. providers.json is restored byte-for-byte on exit.");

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

  await ensurePaidReady(health0);
  const backup = backupProviders(providersPath);
  restoreState.backupPath = backup.backupPath;
  restoreState.originalBytes = backup.originalBytes;
  restoreState.originalConfig = {
    settings: liveConfig.settings,
    profiles: liveConfig.profiles,
  };

  const paid0 = paidUsdOf(health0);
  const ctx = { base: args.url, proxyKey, paid0, health0 };
  const nonce = crypto.randomBytes(4).toString("hex");
  const rows = [];
  const regressions = [];
  let aborted = "";

  try {
    const nextProfiles = { ...liveConfig.profiles, ...evalProfiles() };
    await postConfig(args.url, proxyKey, {
      settings: { ...(liveConfig.settings || {}), requestTimeoutMs: 120000 },
      profiles: nextProfiles,
    });
    const installed = await getConfig(args.url, proxyKey);
    for (const name of [CTRL, TRT]) {
      const profile = installed.profiles?.[name];
      if (!profile) throw new Error(`profile ${name} was not installed`);
      if (profile.routingMode && profile.routingMode !== "paid-only") {
        throw new Error(`profile ${name} routingMode is ${profile.routingMode}, expected paid-only`);
      }
      if (!Array.isArray(profile.waterfall) || profile.waterfall[0] !== PAID_PROVIDER) {
        throw new Error(`profile ${name} waterfall must start with ${PAID_PROVIDER}`);
      }
    }
    console.log(`Installed ${CTRL} and ${TRT} on ${PAID_PROVIDER} (${health0.quotas[PAID_PROVIDER].model || "paid model"})`);

    for (const task of TASKS) {
      await spendGuard(ctx);
      console.log(`\n=== Task ${task.id}: ${task.title} ===`);
      const ctrl = await runArm(ctx, task, CTRL, nonce);
      console.log(
        `  control  ${ctrl.pass ? "PASS" : "FAIL"} HTTP ${ctrl.status} tokens=${ctrl.tokens} cost=${money(ctrl.cost)} source=${ctrl.costSource} route=${ctrl.provider || "-"} ${ctrl.latencyMs}ms`,
      );
      if (!ctrl.pass) console.log(`           missing=${ctrl.missing.join(",") || "-"} ${ctrl.error || redact(ctrl.text).slice(0, 120)}`);
      const trt = await runArm(ctx, task, TRT, nonce);
      console.log(
        `  treatment ${trt.pass ? "PASS" : "FAIL"} HTTP ${trt.status} tokens=${trt.tokens} cost=${money(trt.cost)} source=${trt.costSource} route=${trt.provider || "-"} ${trt.latencyMs}ms`,
      );
      if (!trt.pass) console.log(`           missing=${trt.missing.join(",") || "-"} ${trt.error || redact(trt.text).slice(0, 120)}`);
      if (ctrl.pass && !trt.pass) {
        regressions.push({
          task: `${task.id} ${task.title}`,
          missing: trt.missing,
          reply: redact(trt.text).slice(0, 240),
        });
      }
      rows.push({
        task: `${task.id} ${task.title}`,
        ctrlPass: ctrl.pass ? "PASS" : "FAIL",
        trtPass: trt.pass ? "PASS" : "FAIL",
        ctrlTok: String(ctrl.tokens),
        trtTok: String(trt.tokens),
        cut: `${cutPct(ctrl.tokens, trt.tokens)}%`,
        ctrlUsd: money(ctrl.cost),
        trtUsd: money(trt.cost),
        latency: `${Math.round(ctrl.latencyMs)}/${Math.round(trt.latencyMs)}ms`,
        ctrl,
        trt,
      });
    }
  } catch (err) {
    aborted = redact(err.message || String(err));
    console.error(`\nABORT: ${aborted}`);
    process.exitCode = 1;
  }

  let health1 = health0;
  try {
    health1 = await getHealth(args.url, proxyKey);
  } catch {
    health1 = health0;
  }

  const restored = await restoreLiveAndDisk();
  const afterBytes = fs.existsSync(providersPath) ? fs.readFileSync(providersPath) : Buffer.alloc(0);
  const byteIdentical = restoreState.originalBytes && Buffer.compare(afterBytes, restoreState.originalBytes) === 0;
  const backupGone = !restoreState.backupPath || !fs.existsSync(restoreState.backupPath);

  const ctrlScore = rows.filter((row) => row.ctrl.pass).length;
  const trtScore = rows.filter((row) => row.trt.pass).length;
  const ctrlTokens = rows.reduce((sum, row) => sum + Number(row.ctrl.tokens || 0), 0);
  const trtTokens = rows.reduce((sum, row) => sum + Number(row.trt.tokens || 0), 0);
  const ctrlCost = rows.reduce((sum, row) => sum + Number(row.ctrl.cost || 0), 0);
  const trtCost = rows.reduce((sum, row) => sum + Number(row.trt.cost || 0), 0);
  const paidDelta = paidUsdOf(health1) - paid0;
  const sources = [...new Set(rows.flatMap((row) => [row.ctrl.costSource, row.trt.costSource]).filter(Boolean))];

  console.log("\nSide-by-side quality table");
  printTable(rows);
  console.log(`Overall score: Control ${ctrlScore}/6 vs Treatment ${trtScore}/6`);
  console.log(`Total tokens: Control ${ctrlTokens} vs Treatment ${trtTokens} (saved ${cutPct(ctrlTokens, trtTokens)}%)`);
  console.log(`Arm cost sum: Control ${money(ctrlCost)} vs Treatment ${money(trtCost)} (delta ${money(trtCost - ctrlCost)})`);
  console.log(`Real paidUsd delta: ${money(paidDelta)} (${paidDelta})`);
  console.log(`costSource: ${sources.join(", ") || "unknown"}`);
  if (regressions.length) {
    console.log("Treatment missed a fact Control got right:");
    for (const item of regressions) {
      console.log(`  - ${item.task}: missing ${item.missing.join(", ") || "(route/http)"} | reply=${item.reply || "(empty)"}`);
    }
  } else {
    console.log("No task where Treatment missed a fact Control got right.");
  }
  if (aborted) console.log(`Run aborted: ${aborted}`);
  console.log(`providers.json restored byte-for-byte: ${byteIdentical ? "yes" : "NO"}`);
  console.log(`temp backup deleted: ${backupGone ? "yes" : "NO"}`);
  console.log(`live restore helper: ${restored.disk?.ok ? "ok" : restored.disk?.reason || "unknown"}`);

  if (!byteIdentical || !backupGone) process.exitCode = 1;
  if (trtScore < ctrlScore || regressions.length) process.exitCode = 1;
  if (aborted) process.exitCode = 1;
}

await main();
