#!/usr/bin/env node
import "../src/node-check.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  loadConfig,
  loadDotEnv,
  generateProxyApiKey,
  stingyHome,
  ensureHome,
  writeSecretFile,
  defaultExamplePath,
  atomicWriteJson,
  applyInitProviderSelection,
  freshInstallProfiles,
  enableSubscriptionPassthrough,
  hasControlChars,
  zeroConfigNotice,
} from "../src/config.js";
import { loadState, flushStateSync, cacheMetrics, acquireStateLock, releaseStateLock } from "../src/state.js";
import { listenProxy } from "../src/server.js";
import { findCloudflared, startTunnel, stopTunnel, cloudflaredInstallHelp } from "../src/tunnel.js";
import { checkPort, runDoctor } from "../src/doctor.js";
import { shadowBasis } from "../src/pricing.js";
import { runtimeSnippets } from "../src/runtime-setup.js";
import { runSync } from "../src/sync.js";
import { runAddWizard, runModelsCommand } from "../src/add-provider.js";
import { runCleanMemory } from "../src/clean-memory.js";
import { routeChat } from "../src/router.js";
import { readHookState, runHookCli } from "../src/hook.js";
import { runMcpCli } from "../src/mcp.js";
import { runClipCli } from "../src/clip.js";
import { confirm, parseWrapperArgv, runWrapper } from "../src/wrapper.js";
import { runReceipt } from "../src/receipt.js";
import { runConnect } from "../src/connect.js";
import { SELF, setupClaude } from "../src/setup-cli.js";
import { easySetup } from "../src/easy-setup.js";
import { exitWhenWritten } from "../src/exit.js";
import { formatReport, planReport } from "../src/plan-report.js";
import { checkForUpdate, updateNotice } from "../src/update-check.js";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--tunnel") args.tunnel = true;
    else if (token === "--local") args.local = true;
    else if (token === "--port") args.port = Number(argv[++i]);
    else if (token === "--host") args.host = argv[++i];
    else if (token.startsWith("--port=")) args.port = Number(token.slice(7));
    else if (token.startsWith("--host=")) args.host = token.slice(7);
    else if (token === "--total") args.total = argv[++i] ?? "";
    else if (token.startsWith("--total=")) args.total = token.slice(8);
    else if (token === "--subagents") args.subagents = argv[++i] ?? "";
    else if (token.startsWith("--subagents=")) args.subagents = token.slice(12);
    else if (token === "--subagent-calls") args.subagentCalls = argv[++i] ?? "";
    else if (token.startsWith("--subagent-calls=")) args.subagentCalls = token.slice(17);
    else if (token === "--max-subagents") args.maxSubagents = argv[++i] ?? "";
    else if (token.startsWith("--max-subagents=")) args.maxSubagents = token.slice(16);
    else if (token === "--days") args.days = argv[++i] ?? "";
    else if (token.startsWith("--days=")) args.days = token.slice(7);
    else if (token === "--json") args.json = true;
    else if (token === "--test-alert") args.testAlert = true;
    else if (token === "--search") args.search = argv[++i];
    else if (token.startsWith("--search=")) args.search = token.slice(9);
    else if (token === "--dialect") args.dialect = argv[++i];
    else if (token.startsWith("--dialect=")) args.dialect = token.slice(10);
    else if (token === "--dry-run") args.dryRun = true;
    else if (token === "--apply") args.apply = true;
    else if (token === "--merge") args.merge = true;
    else if (token === "--allow-paid") args.allowPaid = true;
    else if (token === "--yes") args.yes = true;
    else if (token === "--stale-days") args.staleDays = Number(argv[++i]);
    else if (token.startsWith("--stale-days=")) args.staleDays = Number(token.slice(13));
    else if (token === "--profile") args.profile = argv[++i];
    else if (token.startsWith("--profile=")) args.profile = token.slice(10);
    else if (token === "--target") args.target = argv[++i];
    else if (token.startsWith("--target=")) args.target = token.slice(9);
    else if (token === "--print-config") args.printConfig = true;
    else if (token === "--stdin") args.stdin = true;
    else if (token === "--stdout") args.stdout = true;
    else if (token === "--mode") args.mode = argv[++i];
    else if (token.startsWith("--mode=")) args.mode = token.slice(7);
    else if (token === "--kind") args.kind = argv[++i];
    else if (token.startsWith("--kind=")) args.kind = token.slice(7);
    else if (token === "--no-redact") args.noRedact = true;
    else if (token === "--max-chars") args.maxChars = Number(argv[++i]);
    else if (token.startsWith("--max-chars=")) args.maxChars = Number(token.slice(12));
    else args._.push(token);
  }
  return args;
}

const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const HEADLINE = `StingyRoute ${version}: a safety net for building with AI
See what will change. Know if it was tested. Undo it if it's wrong.`;

function printHelp() {
  console.log(`${HEADLINE}

  stingyroute                               Set it up, or update it. Shows the plan and asks first.
  stingyroute now                           See what your agents are doing, and which ones need you.
  stingyroute undo                          Put a project back to how it was before the agent changed it.
  stingyroute explain on|off                Claude Code and Codex say what will change, and ask first.
  stingyroute explain agents on|off         Other agents ask before something hard to undo, and get undo.
  stingyroute usage                         See where your Claude plan went.
  stingyroute budget                        See today's spend with API keys, or set a daily limit.
  stingyroute doctor                        Check your setup when something does not work.

All commands: stingyroute help all
`);
}

function printAllCommands() {
  console.log(`${HEADLINE}

Start here:
  stingyroute setup                         Find Claude Code, Codex and API keys, then set them up after one yes.
                                            In a terminal, "npx stingyroute" does the same

On a subscription:
  stingyroute setup claude                  Claude Pro or Max: add StingyRoute to Claude Code as a plugin.
                                            Claude Code keeps its own login and connection
  stingyroute usage [--days 7]              See where your Claude plan went: long conversations, breaks, models, tools
  stingyroute codex                         ChatGPT plan: run Codex through the proxy (asks once)

Usage (bring your own API keys):
  stingyroute connect [ollama|openrouter|gemini|groq] [--local]
                                            Set up free providers: local Ollama, OpenRouter login, guided keys
  stingyroute init                          Configure your own provider API keys (optional if a key is already
                                            in your environment)
  stingyroute setup <runtime>               Print the config for opencode, opencode-v1, gemini-cli, cline,
                                            openclaw, openhands, goose, pi, aider, freefall or browser-use
  stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel] [--local]
  stingyroute [--port 8787] [--local] claude [args...]
  stingyroute [--port 8787] [--local] codex [args...]
  stingyroute budget [<agent> <dollars>]    Show today's spend, or give one agent its own daily limit.
                                            Also: +<dollars>, pause, resume, off, --total <dollars>, --test-alert
  stingyroute budget --subagent-calls 60    Stop each Claude Code subagent after 60 tool calls (subscriptions too).
                                            --subagents 0.50 limits its spend with API keys,
                                            --max-subagents 20 how many one session may start
  stingyroute explain on|off                Claude Code says in plain words what will change, before it changes files.
  stingyroute explain agents on|off         Agents that use the proxy ask in their chat before something hard to undo.
  stingyroute background on|off             Run in the background and start with your computer.
  stingyroute now                           Show what your agents are doing, and which ones need you.
  stingyroute undo [list | <number>]        Put a project back to how it was before the agent changed it.
  stingyroute --version                     Show which version this is.
  stingyroute stats
  stingyroute [--port 8787] receipt         Screenshot-friendly spend receipt from the running proxy
  stingyroute [--port 8787] doctor
  stingyroute sync
  stingyroute add
  stingyroute models <providerId-or-baseUrl> [--search <term>] [--dialect openai|gemini|anthropic]
  stingyroute clean-memory <file> [--dry-run] [--apply] [--merge] [--allow-paid] [--stale-days 30] [--profile auto] [--yes]
  stingyroute hook --target <claude|copilot|cursor|codex|antigravity|gemini-cli> [pre-tool|post-tool|pre-compact] [--print-config]
  stingyroute mcp [--print-config]
  stingyroute clip [--mode aggressive|light] [--kind auto|dom|log|file|json] [--no-redact] [--dry-run] [--stdin] [--stdout] [--max-chars N]

Advanced: local subscription passthrough (optional, off by default, loopback only)
  stingyroute setup claude-sub [--local]    Forward your own local Claude Code login to Anthropic
  stingyroute setup codex-sub [--local]     Forward your own local Codex login to OpenAI
  Provider terms apply. See Anthropic's Usage Policy (effective December 8, 2026):
  https://www.anthropic.com/legal/aup
`);
}

async function ask(rl, question) {
  const answer = await rl.question(question);
  return String(answer || "").trim();
}

async function cmdInit() {
  ensureHome();
  const rl = readline.createInterface({ input, output });
  console.log("StingyRoute init: paste API keys you have. Leave blank to skip.\n");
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
    const value = await ask(rl, `${label}: `);
    if (value && hasControlChars(value)) {
      rl.close();
      console.error(`${envName} contains invalid control characters.`);
      process.exit(1);
    }
    keys[envName] = value;
  }
  const enableOllama = (await ask(rl, "Enable local Ollama at http://127.0.0.1:11434/v1? [y/N]: ")).toLowerCase() === "y";

  const envPath = path.join(stingyHome(), ".env");
  const providersPath = path.join(stingyHome(), "providers.json");
  if (fs.existsSync(envPath) || fs.existsSync(providersPath)) {
    const overwrite = (await ask(rl, "Config already exists. Overwrite? [y/N]: ")).toLowerCase();
    if (overwrite !== "y" && overwrite !== "yes") {
      rl.close();
      console.log("Init cancelled.");
      return;
    }
  }
  const modeAnswer = await ask(rl, "How will you mainly use StingyRoute? (1) Free-first + paid fallback [default]  (2) Free-only ($0 hard lock)  (3) Paid-only (same model for less): ");
  rl.close();

  const proxyKey = generateProxyApiKey();
  const envLines = [
    "PORT=8787",
    "HOST=127.0.0.1",
    `PROXY_API_KEY=${proxyKey}`,
    "DAILY_BUDGET_DEFAULT=0.50",
    "# Set both to price the Shadow Bill at one flat rate instead of each model's list price.",
    "# SHADOW_BILL_INPUT_PER_1M=0.50",
    "# SHADOW_BILL_OUTPUT_PER_1M=2.00",
    "BLOB_SPILLOVER_DIR=",
    ...Object.entries(keys).map(([k, v]) => `${k}=${v}`),
    "",
  ];
  writeSecretFile(envPath, envLines.join("\n"));

  const example = applyInitProviderSelection(freshInstallProfiles(JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8"))), keys, { enableOllama, modeAnswer });
  atomicWriteJson(providersPath, example);

  console.log(`\nWrote ${envPath}`);
  console.log(`Wrote ${providersPath}`);
  console.log(`PROXY_API_KEY=${proxyKey}\n`);
  console.log("OpenBot Desktop");
  console.log("  Base URL: http://127.0.0.1:8787/v1");
  console.log(`  API key:  ${proxyKey}\n`);
  console.log("Claude Code");
  console.log("  export ANTHROPIC_BASE_URL=http://127.0.0.1:8787");
  console.log(`  export ANTHROPIC_AUTH_TOKEN=${proxyKey}`);
  console.log("  export ANTHROPIC_MODEL=auto");
  console.log("  Raw claude-* names return 404 unless ANTHROPIC_API_KEY / anthropic-paid is enabled,");
  console.log("  or you set unknownModelBehavior to auto, or you point ANTHROPIC_MODEL at coding / a Claude profile.\n");
  console.log("Generic OpenAI client");
  console.log("  OPENAI_BASE_URL=http://127.0.0.1:8787/v1");
  console.log(`  OPENAI_API_KEY=${proxyKey}`);
  console.log("\nAdvanced, optional: forward your own local Claude Code or Codex login (see provider terms):");
  console.log("  stingyroute setup claude-sub");
  console.log("  stingyroute setup codex-sub");
}

// Variables that would make Claude Code skip the subscription login or ask it for a model it does not have.
const CLAUDE_SUB_CONFLICTS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"];

function claudeSubInstructions(origin, shellConflicts) {
  return [
    "",
    "Start the proxy (restart it if it is already running):",
    "  stingyroute start",
    "",
    "Then point Claude Code at it. PowerShell:",
    `  $env:ANTHROPIC_BASE_URL = "${origin}"`,
    "  # Optional (Claude Code v2.1.273+), needed for offloading Explore and auxiliary turns:",
    '  $env:CLAUDE_CODE_GATEWAY_HINT_HEADERS = "1"',
    "",
    "Bash / Zsh:",
    `  export ANTHROPIC_BASE_URL=${origin}`,
    "  export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1",
    "",
    "Do NOT set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN (or an apiKeyHelper) with a Claude Pro/Max",
    "subscription. Any of them replaces your subscription login. Unset ANTHROPIC_MODEL=auto as well.",
    ...(shellConflicts.length ? [`WARNING: set in this shell right now: ${shellConflicts.join(", ")}`] : []),
    "",
    "Offloading is off until you turn on \"Offload Explore & Aux\" on the dashboard.",
    `Dashboard: ${origin}/`,
  ];
}

function codexSubInstructions(origin) {
  return [
    "",
    "Edit ~/.codex/config.toml (Windows: %USERPROFILE%\\.codex\\config.toml).",
    "model_provider must sit above the first [section]:",
    "",
    'model_provider = "stingyroute"',
    "",
    "[model_providers.stingyroute]",
    'name = "StingyRoute Local"',
    `base_url = "${origin}/v1"`,
    'wire_api = "responses"',
    "supports_websockets = false",
    "requires_openai_auth = true",
    "",
    "Remove env_key, experimental_bearer_token and auth from that provider, and remove model = \"auto\".",
    "Sign in to Codex with ChatGPT, then start the proxy (restart it if it is already running):",
    "  stingyroute start",
    `Dashboard: ${origin}/`,
  ];
}

async function runEasySetup(args) {
  const ask = input.isTTY && process.stderr.isTTY ? confirm : null;
  if (!(await easySetup({ env: { ...process.env }, ask, yes: Boolean(args.yes) }))) process.exitCode = 1;
}

export function cmdSetup(args) {
  const target = args._[1];
  if (target === "claude") return setupClaude();
  if (!target) return runEasySetup(args);
  const kind = { "claude-sub": "claude", "codex-sub": "codex", codex: "codex" }[target];
  const snippets = runtimeSnippets(`http://127.0.0.1:${args.port || Number(process.env.PORT) || 8787}`);
  if (Object.hasOwn(snippets, target || "")) return console.log(snippets[target].join("\n"));
  if (!kind) throw new Error(`Usage: stingyroute setup <claude|codex|claude-sub|codex-sub|${Object.keys(snippets).join("|")}>`);
  // Read the shell's own variables before .env adds StingyRoute's provider keys to this process.
  const shellConflicts = CLAUDE_SUB_CONFLICTS.filter((name) => process.env[name]);
  loadDotEnv(process.cwd(), Boolean(args.local));
  const { file, created } = enableSubscriptionPassthrough(kind, { local: Boolean(args.local) });
  console.log(`${created ? "Created" : "Updated"} ${file}`);
  console.log(`settings.subscriptionPassthrough.${kind} = true`);
  const origin = `http://127.0.0.1:${Number(process.env.PORT) || 8787}`;
  if (kind === "claude") {
    console.log(claudeSubInstructions(origin, shellConflicts).join("\n"));
    console.log("\nProvider terms apply to you. Anthropic's Usage Policy (effective December 8, 2026) prohibits services that route requests through consumer subscriptions.");
    console.log("Read https://www.anthropic.com/legal/aup and https://code.claude.com/docs/en/legal-and-compliance before using subscription passthrough.");
    console.log('The plugin does not route your requests: run "stingyroute setup claude" to use it instead.');
  } else {
    console.log("\nSign in to Codex with ChatGPT (codex login), then run:\n  stingyroute codex\n\nTo use plain \"codex\" instead, set it up by hand.");
    console.log(codexSubInstructions(origin).join("\n"));
    console.log("\nOpenAI's terms apply to you: https://openai.com/policies/terms-of-use/");
  }
  const host = String(process.env.HOST || "").trim().toLowerCase();
  if (host && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    console.log(`\nWARNING: HOST=${host}. Subscription passthrough only works when StingyRoute binds to 127.0.0.1.`);
  }
}

function pad(value, width) {
  return String(value).padEnd(width);
}

function formatRate(rate) {
  if (rate == null || !Number.isFinite(rate)) return "-";
  return `${(rate * 100).toFixed(1)}%`;
}

function cmdStats(args) {
  loadDotEnv(process.cwd(), Boolean(args.local));
  let runtime = {};
  try {
    const config = loadConfig({ local: Boolean(args.local) });
    runtime = config.runtime;
  } catch {
    // Stats can still print the ledger if providers.json is missing.
  }
  const state = loadState({ reload: true, persist: false });
  const t = state.totals;
  const cache = cacheMetrics(t);
  const today = state.days[new Date().toISOString().slice(0, 10)] || { paidSpendUsd: 0, shadowBillUsd: 0, byAgent: {}, byProfile: {} };
  const freePct = t.requests ? ((t.freeHits / t.requests) * 100).toFixed(1) : "0.0";
  const saved = (t.shadowBillUsd || 0) - (t.paidSpendUsd || 0);
  console.log("StingyRoute stats");
  console.log("---------------------------------------------");
  console.log(`${pad("Total Requests", 28)} ${t.requests}`);
  console.log(`${pad("Free-Tier Hit %", 28)} ${freePct}%`);
  console.log(`${pad("Cache Hit %", 28)} ${formatRate(cache.cacheHitRate)}`);
  console.log(`${pad("Paid Cached Tokens", 28)} ${cache.totalPaidCachedTokens}/${cache.totalPaidPromptTokens}`);
  console.log(`${pad("All Cached Tokens", 28)} ${cache.allCachedTokens}/${cache.allPromptTokens} (${formatRate(cache.allCacheHitRate)})`);
  console.log(`${pad("Cached Requests", 28)} ${cache.cachedRequestCount}`);
  console.log(`${pad("Raw Tokens", 28)} ${t.rawTokens}`);
  console.log(`${pad("Forwarded Tokens", 28)} ${t.forwardedTokens}`);
  console.log(`${pad("Tokens Stripped", 28)} ${t.tokensStripped}`);
  console.log(`${pad("Today Paid Spend", 28)} ${formatUsd(today.paidSpendUsd)}`);
  console.log(`${pad("Actual Paid", 28)} ${formatUsd(t.paidSpendUsd)}`);
  console.log(`${pad("Reported Cost", 28)} ${formatUsd(t.reportedCostUsd)}`);
  console.log(`${pad("Estimated Cost", 28)} ${formatUsd(t.estimatedCostUsd)}`);
  console.log(`${pad("Shadow Bill", 28)} ${formatUsd(t.shadowBillUsd)}`);
  console.log(`${pad("USD Saved", 28)} ${formatUsd(saved)} vs the Shadow Bill (${shadowBasis(runtime).label})`);
  console.log(`${pad("Log Noise Tokens", 28)} ${t.logNoiseStrippedTokens || 0}`);
  console.log(`${pad("Tail Dedup Text", 28)} ${t.tailDedupTextTokens || 0}`);
  console.log(`${pad("Tail Dedup Images", 28)} ${t.tailDedupImagesCount || 0}`);
  console.log(`${pad("Net Cache ROI", 28)} ${formatUsd(t.netCacheRoiUsd)}`);
  console.log(`${pad("Image Cache Hits", 28)} ${t.imageCacheHits || 0}`);
  console.log(`${pad("Image Cache Misses", 28)} ${t.imageCacheMisses || 0}`);
  console.log(`${pad("Image Tokens Saved", 28)} ${t.imageTokensSavedEst || 0}`);
  console.log(`${pad("Memory Sweep Tokens", 28)} ${t.memorySweepTokensSaved || 0}`);
  console.log(`${pad("Schema Tokens Saved", 28)} ${t.schemaTokensSaved || 0}`);
  console.log(`${pad("Tools Pruned", 28)} ${t.toolsPrunedCount || 0}`);
  const hooks = readHookState();
  console.log(`${pad("Hook Calls", 28)} ${hooks.hookCallsCount}`);
  console.log(`${pad("Hook Tokens Saved (est.)", 28)} ${hooks.hookTokensSaved}`);
  if (state.prefixAnatomy) {
    const prefix = state.prefixAnatomy;
    console.log("Prefix Anatomy");
    console.log(`  system ${prefix.systemTokens || 0} | tools ${prefix.toolsTokens || 0} | messages ${prefix.messagesTokens || 0}`);
    console.log(`  tools ${prefix.toolsCount || 0} | prefix ${prefix.totalPrefixTokens || 0}`);
    console.log(`  groups ${(prefix.groups || []).slice(0, 3).map((group) => group.prefix + ":" + group.tokens).join(", ") || "none"}`);
    console.log(`  top ${(prefix.topTools || []).slice(0, 3).map((tool) => tool.name + ":" + tool.tokens).join(", ") || "none"}`);
  }
  console.log("---------------------------------------------");
  console.log("Today by agent");
  for (const [agent, usd] of Object.entries(today.byAgent || {})) console.log(`  ${agent}: ${formatUsd(usd)}`);
  console.log("Today by profile");
  for (const [profile, usd] of Object.entries(today.byProfile || {})) console.log(`  ${profile}: ${formatUsd(usd)}`);
}

function formatUsd(value) {
  const amount = Number(value || 0);
  if (!amount) return "$0.00";
  if (Math.abs(amount) < 0.0001) return `$${amount.toFixed(6)}`;
  return `$${amount.toFixed(4)}`;
}

async function cmdUsage(args) {
  const days = args.days === undefined ? 7 : Number(args.days);
  if (!(Number.isInteger(days) && days >= 1 && days <= 365)) throw new Error("--days must be a whole number from 1 to 365");
  const report = await planReport({ days });
  let hooks = {};
  try {
    hooks = readHookState();
  } catch {
    // A damaged counter file is no reason to hold back the report.
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatReport(report, hooks));
}

async function cmdStart(args) {
  const config = loadConfig({ port: args.port, host: args.host, tunnel: Boolean(args.tunnel), local: Boolean(args.local) });
  if (args.tunnel && !config.runtime.proxyApiKey) {
    console.error("PROXY_API_KEY is required with --tunnel. Run stingyroute init or set PROXY_API_KEY in .env.");
    process.exit(1);
  }
  if (args.tunnel && !findCloudflared()) {
    console.error(cloudflaredInstallHelp());
    process.exit(1);
  }
  // Take the lock before reading the ledger. Loading it also saves it on exit, so a refused second start would
  // overwrite the running proxy's file, and a quick restart could miss the old process's last save.
  acquireStateLock();
  try {
    // Fail before listening if the ledger is damaged, rather than on the first request.
    loadState({ reload: true });
  } catch (err) {
    releaseStateLock();
    throw err;
  }
  process.on("exit", releaseStateLock);
  let server;
  try {
    config.runtime.limitLog = true;
    server = await listenProxy(config);
  } catch (err) {
    if (err.code !== "EADDRINUSE") throw err;
    throw new Error((await checkPort(config.runtime.port, config.runtime.host)).message);
  }
  console.log(`StingyRoute listening on http://${config.runtime.host}:${config.runtime.port}`);
  console.log(`Dashboard: http://${config.runtime.host}:${config.runtime.port}/`);
  if (config.runtime.envFile) console.log(`Env: ${config.runtime.envFile}`);
  else if (!config.runtime.zeroConfig) console.log("Env: none. Copy .env.example to .env and set OPENROUTER_API_KEY.");
  if (config.runtime.zeroConfig) {
    console.log(zeroConfigNotice(config));
    if (!config.runtime.zeroConfig.keys.length) console.log(`On a Claude or ChatGPT subscription? Run: ${SELF} setup`);
  }
  // Only for a person at a terminal.
  if (output.isTTY) checkForUpdate({ settings: config.settings }).then(() => { const notice = updateNotice({ settings: config.settings }); if (notice) console.log(notice); });
  let tunnel = null;
  if (args.tunnel) {
    tunnel = await startTunnel(config.runtime.port);
    config.runtime.tunnelHost = new URL(tunnel.url).hostname;
    console.log("\nTunnel ready. Cursor / Grok Build and OpenBot Cloud must use this public URL:");
    console.log(`  Base URL: ${tunnel.url}/v1`);
    console.log(`  Authorization: Bearer ${config.runtime.proxyApiKey}`);
  }
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    if (tunnel) stopTunnel(tunnel.child);
    // Closing client connections makes in-flight handlers abort and record their spend
    // before the process exits.
    const finish = () => {
      flushStateSync();
      releaseStateLock();
      process.exit(0);
    };
    server.close();
    server.closeAllConnections();
    // Handlers record abort spend shortly after their connections close, so wait for them.
    const deadline = Date.now() + 5000;
    const waitForHandlers = () => {
      if (!server.activeRequests || Date.now() > deadline) finish();
      else setTimeout(waitForHandlers, 20);
    };
    waitForHandlers();
  };
  process.on("SIGINT", shutdown);
  // Windows cannot deliver SIGINT to a child process, so a parent can ask over IPC instead.
  process.on("message", (message) => {
    if (message === "stingyroute:shutdown") shutdown();
  });
  process.on("SIGTERM", shutdown);
}

async function cmdDoctor(args) {
  const config = loadConfig({ port: args.port, local: Boolean(args.local) });
  await runDoctor(config);
}

async function cmdSync(args) {
  const config = loadConfig({ local: Boolean(args.local) });
  await runSync(config);
}

async function cmdAdd(args) {
  await runAddWizard({ local: Boolean(args.local) });
}

async function cmdModels(args) {
  await runModelsCommand({
    target: args._[1],
    search: args.search || "",
    dialect: args.dialect || "",
    local: Boolean(args.local),
  });
}

export async function mergeMemoryChunk(config, chunk, options) {
  const profileName = options.profile || "auto";
  const profile = config.profiles[profileName] || config.profiles.auto;
  const waterfall = (profile.waterfall || []).filter((id) => {
    const provider = config.providers.find((item) => item.id === id);
    if (!provider || provider.enabled === false) return false;
    if (!options.allowPaid && provider.isFree !== true) return false;
    return true;
  });
  if (!waterfall.length) throw new Error("clean-memory --merge needs a free provider unless --allow-paid is set");
  const headers = {
    "content-type": "application/json",
    "x-stingy-profile": profileName,
    "x-stingy-agent": "clean-memory",
  };
  if (!options.allowPaid) headers["x-stingy-free-only"] = "1";
  if (config.runtime.proxyApiKey) headers.authorization = `Bearer ${config.runtime.proxyApiKey}`;
  try {
    const res = await fetch(`http://127.0.0.1:${config.runtime.port || 8787}/v1/chat/completions`, {
      method: "POST",
      headers,
      signal: AbortSignal.timeout(config.settings?.requestTimeoutMs || 60000),
      body: JSON.stringify({
        model: profileName,
        max_tokens: 1200,
        stream: false,
        messages: [
          { role: "system", content: "Tighten and merge overlapping bullets. Do not invent facts. Do not drop unique entries. Return only the rewritten text." },
          { role: "user", content: chunk },
        ],
      }),
    });
    if (res.ok) {
      const json = await res.json();
      if (json?.choices?.[0]?.finish_reason !== "stop") throw new Error("clean-memory merge requires finish_reason stop");
      const content = json?.choices?.[0]?.message?.content;
      const text = typeof content === "string" ? content : "";
      if (!text.trim()) throw new Error("clean-memory merge returned empty text");
      return text.trim();
    }
    const json = await res.json().catch(() => ({}));
    throw Object.assign(new Error(json?.error?.message || `clean-memory merge proxy HTTP ${res.status}`), { status: res.status, proxyReply: true });
  } catch (err) {
    if (/truncated|empty text/.test(String(err.message || ""))) throw err;
    if (err?.proxyReply) throw err;
    const code = err?.cause?.code || err?.code || "";
    if (code !== "ECONNREFUSED") throw err;
  }
  // Routing here writes state.json from this process, which must not race a running proxy.
  try {
    acquireStateLock();
  } catch (err) {
    throw new Error(`${err.message} Start the proxy so clean-memory can use it, then retry.`);
  }
  process.on("exit", releaseStateLock);
  const result = await routeChat({
    config: { ...config, profiles: { ...config.profiles, [profileName]: { ...profile, waterfall } } },
    body: {
      model: profileName,
      max_tokens: 1200,
      stream: false,
      messages: [
        {
          role: "system",
          content: "Tighten and merge overlapping bullets. Do not invent facts. Do not drop unique entries. Return only the rewritten text.",
        },
        { role: "user", content: chunk },
      ],
    },
    headers: { "x-stingy-profile": profileName, "x-stingy-agent": "clean-memory" },
    log: null,
  });
  if (result.status !== 200) throw new Error("clean-memory merge failed");
  if (result.json?.choices?.[0]?.finish_reason !== "stop") throw new Error("clean-memory merge requires finish_reason stop");
  const content = result.json?.choices?.[0]?.message?.content;
  const text = typeof content === "string" ? content : "";
  if (!text.trim()) throw new Error("clean-memory merge returned empty text");
  return text.trim();
}

async function cmdCleanMemory(args) {
  const file = args._[1];
  if (!file) throw new Error("Usage: stingyroute clean-memory <file>");
  const config = args.merge ? loadConfig({ local: Boolean(args.local) }) : null;
  const result = await runCleanMemory({
    file,
    apply: Boolean(args.apply) && !args.dryRun,
    dryRun: Boolean(args.dryRun),
    merge: Boolean(args.merge),
    allowPaid: Boolean(args.allowPaid),
    staleDays: args.staleDays ?? 30,
    profile: args.profile || "auto",
    yes: Boolean(args.yes),
    mergeFn: args.merge ? (chunk, opts) => mergeMemoryChunk(config, chunk, opts) : undefined,
    print: (text) => console.log(text),
  });
  if (!result.shown) {
    console.log(result.report);
    if (result.diff) {
      console.log("");
      console.log(result.diff);
    }
  }
  if (result.wrote) console.log(`Wrote ${file} (backup ${result.backup})`);
  else console.log(args.apply ? "No changes written." : "Dry run. Re-run with --apply to write.");
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  const candidates = [entry];
  if (!path.extname(entry)) candidates.push(`${entry}.js`);
  for (const candidate of candidates) {
    try {
      if (fs.realpathSync(candidate) === fs.realpathSync(self)) return true;
    } catch {
      // Fall through to a resolved-path compare when realpath cannot see the entry.
    }
    if (pathToFileURL(path.resolve(candidate)).href === import.meta.url) return true;
  }
  return false;
}

if (invokedDirectly()) {
  // Wrapper commands pass their arguments through untouched, so handle them before parseArgs.
  const wrapper = parseWrapperArgv(process.argv.slice(2));
  if (wrapper) {
    try {
      await exitWhenWritten(await runWrapper(wrapper));
    } catch (err) {
      console.error(err.message || err);
      process.exit(err.exitCode || 1);
    }
  }

  const args = parseArgs(process.argv.slice(2));
  // Someone who types just "npx stingyroute" wants it set up. Scripts and agents still get the help.
  const command = args._[0] || (input.isTTY && output.isTTY ? "setup" : "help");

  try {
    if (command === "init") await cmdInit();
    else if (command === "setup") await cmdSetup(args);
    else if (command === "start") await cmdStart(args);
    else if (command === "stats") cmdStats(args);
    else if (command === "budget") await (await import("../src/budget-cli.js")).runBudgetCli(args);
    else if (command === "explain") await (await import("../src/budget-cli.js")).runExplainCli(args);
    else if (command === "background") await (await import("../src/background.js")).runBackgroundCli(args);
    else if (command === "now") await (await import("../src/budget-cli.js")).runNowCli(args);
    else if (command === "undo") process.exitCode = (await (await import("../src/undo.js")).runUndoCli(args, { ask: input.isTTY && output.isTTY ? confirm : null })) ? 0 : 1;
    else if (command === "receipt") await exitWhenWritten(await runReceipt(args));
    else if (command === "doctor") await cmdDoctor(args);
    else if (command === "sync") await cmdSync(args);
    else if (command === "add") await cmdAdd(args);
    else if (command === "connect") {
      const { connected } = await runConnect({ target: args._[1], local: Boolean(args.local) });
      if (!connected.length) process.exitCode = 1;
    }
    else if (command === "models") await cmdModels(args);
    else if (command === "clean-memory") await cmdCleanMemory(args);
    else if (command === "usage") await cmdUsage(args);
    else if (command === "hook") await exitWhenWritten(await runHookCli(args));
    else if (command === "mcp") await exitWhenWritten(await runMcpCli(args));
    else if (command === "clip") await exitWhenWritten(await runClipCli(args));
    else if (["--version", "-v", "version"].includes(command)) console.log(version);
    else if (args._[1] === "all") printAllCommands();
    else printHelp();
  } catch (err) {
    console.error(err.message || err);
    process.exit(1);
  }
}

