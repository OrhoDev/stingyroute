#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import {
  loadConfig,
  loadDotEnv,
  generateProxyApiKey,
  stingyHome,
  ensureHome,
  writeSecretFile,
  defaultExamplePath,
} from "../src/config.js";
import { loadState, flushStateSync } from "../src/state.js";
import { listenProxy } from "../src/server.js";
import { findCloudflared, startTunnel, stopTunnel, cloudflaredInstallHelp } from "../src/tunnel.js";
import { runDoctor } from "../src/doctor.js";
import { runSync } from "../src/sync.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--tunnel") args.tunnel = true;
    else if (token === "--port") args.port = Number(argv[++i]);
    else if (token === "--host") args.host = argv[++i];
    else if (token.startsWith("--port=")) args.port = Number(token.slice(7));
    else if (token.startsWith("--host=")) args.host = token.slice(7);
    else args._.push(token);
  }
  return args;
}

function printHelp() {
  console.log(`StingyRoute — local LLM cost-saving proxy

Usage:
  stingyroute init
  stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel]
  stingyroute stats
  stingyroute doctor
  stingyroute sync
`);
}

async function ask(rl, question) {
  const answer = await rl.question(question);
  return String(answer || "").trim();
}

async function cmdInit() {
  ensureHome();
  const rl = readline.createInterface({ input, output });
  console.log("StingyRoute init — paste API keys you have. Leave blank to skip.\n");
  const keys = {};
  const prompts = [
    ["GEMINI_API_KEY", "Gemini API key"],
    ["VAAYA_API_KEY", "Vaaya API key"],
    ["GROQ_API_KEY", "Groq API key"],
    ["OPENROUTER_API_KEY", "OpenRouter API key"],
    ["DEEPSEEK_API_KEY", "DeepSeek API key"],
    ["ANTHROPIC_API_KEY", "Anthropic API key"],
    ["OPENAI_API_KEY", "OpenAI API key"],
    ["OLLAMA_API_KEY", "Ollama key (optional, local Ollama usually needs none)"],
  ];
  for (const [envName, label] of prompts) {
    keys[envName] = await ask(rl, `${label}: `);
  }
  const enableOllama = (await ask(rl, "Enable local Ollama at http://127.0.0.1:11434/v1? [y/N]: ")).toLowerCase() === "y";
  rl.close();

  const proxyKey = generateProxyApiKey();
  const envLines = [
    "PORT=8787",
    "HOST=127.0.0.1",
    `PROXY_API_KEY=${proxyKey}`,
    "DAILY_BUDGET_DEFAULT=0.50",
    "SHADOW_BILL_INPUT_PER_1M=0.50",
    "SHADOW_BILL_OUTPUT_PER_1M=2.00",
    "BLOB_SPILLOVER_DIR=",
    ...Object.entries(keys).map(([k, v]) => `${k}=${v}`),
    "",
  ];
  const envPath = path.join(stingyHome(), ".env");
  writeSecretFile(envPath, envLines.join("\n"));

  const example = JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8"));
  const enabledByKey = {
    "gemini-free": Boolean(keys.GEMINI_API_KEY),
    "vaaya-free": Boolean(keys.VAAYA_API_KEY),
    "vaaya-vision-free": Boolean(keys.VAAYA_API_KEY),
    "groq-free": Boolean(keys.GROQ_API_KEY),
    "openrouter-free": Boolean(keys.OPENROUTER_API_KEY),
    "openrouter-paid": Boolean(keys.OPENROUTER_API_KEY),
    "deepseek-paid": Boolean(keys.DEEPSEEK_API_KEY),
    "anthropic-paid": Boolean(keys.ANTHROPIC_API_KEY),
    "ollama-local": enableOllama,
  };
  example.providers = example.providers.map((provider) => ({
    ...provider,
    enabled: Boolean(enabledByKey[provider.id]),
  }));
  const providersPath = path.join(stingyHome(), "providers.json");
  fs.writeFileSync(providersPath, JSON.stringify(example, null, 2));

  console.log(`\nWrote ${envPath}`);
  console.log(`Wrote ${providersPath}`);
  console.log(`PROXY_API_KEY=${proxyKey}\n`);
  console.log("OpenBot Desktop");
  console.log("  Base URL: http://127.0.0.1:8787/v1");
  console.log(`  API key:  ${proxyKey}\n`);
  console.log("Claude Code");
  console.log("  export ANTHROPIC_BASE_URL=http://127.0.0.1:8787");
  console.log(`  export ANTHROPIC_AUTH_TOKEN=${proxyKey}\n`);
  console.log("Generic OpenAI client");
  console.log("  OPENAI_BASE_URL=http://127.0.0.1:8787/v1");
  console.log(`  OPENAI_API_KEY=${proxyKey}`);
}

function pad(value, width) {
  return String(value).padEnd(width);
}

function cmdStats() {
  loadDotEnv();
  const state = loadState({ reload: true });
  const t = state.totals;
  const today = state.days[new Date().toISOString().slice(0, 10)] || { paidSpendUsd: 0, shadowBillUsd: 0, byAgent: {}, byProfile: {} };
  const freePct = t.requests ? ((t.freeHits / t.requests) * 100).toFixed(1) : "0.0";
  const cachePct = t.requests ? ((t.cacheHits / t.requests) * 100).toFixed(1) : "0.0";
  const saved = (t.shadowBillUsd || 0) - (t.paidSpendUsd || 0);
  console.log("StingyRoute stats");
  console.log("---------------------------------------------");
  console.log(`${pad("Total Requests", 28)} ${t.requests}`);
  console.log(`${pad("Free-Tier Hit %", 28)} ${freePct}%`);
  console.log(`${pad("Cache Hit %", 28)} ${cachePct}%`);
  console.log(`${pad("Raw Tokens", 28)} ${t.rawTokens}`);
  console.log(`${pad("Forwarded Tokens", 28)} ${t.forwardedTokens}`);
  console.log(`${pad("Tokens Stripped", 28)} ${t.tokensStripped}`);
  console.log(`${pad("Today Paid Spend", 28)} $${Number(today.paidSpendUsd || 0).toFixed(4)}`);
  console.log(`${pad("Actual Paid", 28)} $${Number(t.paidSpendUsd || 0).toFixed(4)}`);
  console.log(`${pad("Shadow Bill", 28)} $${Number(t.shadowBillUsd || 0).toFixed(4)}`);
  console.log(`${pad("USD Saved", 28)} $${saved.toFixed(4)}`);
  console.log("---------------------------------------------");
  console.log("Today by agent");
  for (const [agent, usd] of Object.entries(today.byAgent || {})) console.log(`  ${agent}: $${Number(usd).toFixed(4)}`);
  console.log("Today by profile");
  for (const [profile, usd] of Object.entries(today.byProfile || {})) console.log(`  ${profile}: $${Number(usd).toFixed(4)}`);
}

async function cmdStart(args) {
  const config = loadConfig({ port: args.port, host: args.host, tunnel: Boolean(args.tunnel) });
  if (args.tunnel && !config.runtime.proxyApiKey) {
    console.error("PROXY_API_KEY is required with --tunnel. Run stingyroute init or set PROXY_API_KEY in .env.");
    process.exit(1);
  }
  if (args.tunnel && !findCloudflared()) {
    console.error(cloudflaredInstallHelp());
    process.exit(1);
  }
  const server = await listenProxy(config);
  console.log(`StingyRoute listening on http://${config.runtime.host}:${config.runtime.port}`);
  console.log(`Dashboard: http://${config.runtime.host}:${config.runtime.port}/`);
  console.log(config.runtime.envFile ? `Env: ${config.runtime.envFile}` : "Env: none. Copy .env.example to .env and set OPENROUTER_API_KEY.");
  let tunnel = null;
  if (args.tunnel) {
    tunnel = await startTunnel(config.runtime.port);
    console.log("\nTunnel ready. Cursor / Grok Build and OpenBot Cloud must use this public URL:");
    console.log(`  Base URL: ${tunnel.url}/v1`);
    console.log(`  Authorization: Bearer ${config.runtime.proxyApiKey}`);
  }
  const shutdown = () => {
    flushStateSync();
    if (tunnel) stopTunnel(tunnel.child);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function cmdDoctor() {
  const config = loadConfig();
  await runDoctor(config);
}

async function cmdSync() {
  const config = loadConfig();
  await runSync(config);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] || "help";

try {
  if (command === "init") await cmdInit();
  else if (command === "start") await cmdStart(args);
  else if (command === "stats") cmdStats();
  else if (command === "doctor") await cmdDoctor();
  else if (command === "sync") await cmdSync();
  else printHelp();
} catch (err) {
  console.error(err.message || err);
  process.exit(1);
}

void ROOT;
