// `stingyroute budget`: shows and changes agent budgets, in the running proxy when there is one.
import { mergeAgentBudgets, validAgentName } from "./agent-budget-config.js";
import { budgetOverview, parseWebhook, sendAlert } from "./agent-budgets.js";
import { loadConfig, saveLiveConfig } from "./config.js";
import { SELF } from "./setup-cli.js";
import { loadState } from "./state.js";
import { mergeSubagentLimits, validSubagentType } from "./subagent-limits.js";

export const BUDGET_USAGE = `Usage:
  ${SELF} budget                       Show today's spend and limits
  ${SELF} budget <agent> <dollars>     Daily limit for one agent
  ${SELF} budget <agent> +<dollars>    More for today only
  ${SELF} budget <agent> pause|resume  Refuse, or allow again, everything the agent sends
  ${SELF} budget <agent> off           Remove the agent's own limit
  ${SELF} budget --total <dollars|off> Daily limit for all agents together
  ${SELF} budget --subagents <dollars|off>
                                       Most that each subagent may spend (API keys)
  ${SELF} budget --subagent-calls <number|off>
                                       Most tool calls for each Claude Code subagent (subscriptions too)
                                       For one type: --subagents Explore=0.25, --subagent-calls Explore=30
  ${SELF} budget --max-subagents <number|off>
                                       Most subagents one Claude Code session may start in 24 hours
  ${SELF} budget --test-alert          Send a test message to STINGYROUTE_ALERT_WEBHOOK`;

const usd = (value) => `$${Number(value || 0).toFixed(2)}`;

function dollars(text) {
  const match = /^\$?(\d+(?:\.\d+)?)$/.exec(String(text));
  if (!match) throw new Error(`"${text}" is not an amount in dollars, such as 2 or 0.50\n\n${BUDGET_USAGE}`);
  return Number(match[1]);
}

// "60", "off", "Explore=30" or "Explore=off" as an edit of one field.
function subagentField(text, field, read) {
  const at = String(text).lastIndexOf("=");
  const type = at < 0 ? "" : String(text).slice(0, at).trim();
  const amount = String(text).slice(at + 1).trim();
  if (at >= 0 && !validSubagentType(type)) throw new Error(`"${type}" is not a valid subagent type\n\n${BUDGET_USAGE}`);
  const edit = { [field]: amount === "off" ? null : read(amount) };
  return type ? { types: { [type]: edit } } : edit;
}

function callCount(text, what = "tool calls, such as 60") {
  if (!/^[1-9]\d{0,4}$/.test(text)) throw new Error(`"${text}" is not a number of ${what}\n\n${BUDGET_USAGE}`);
  return Number(text);
}

// The change to settings.subagentLimits that --subagents and --subagent-calls ask for, or null.
export function subagentEdit(args) {
  if (args.subagents === undefined && args.subagentCalls === undefined && args.maxSubagents === undefined) return null;
  if (args._[1] || args.total !== undefined) throw new Error(`Set subagent limits in a command of their own\n\n${BUDGET_USAGE}`);
  const spend = args.subagents === undefined ? {} : subagentField(args.subagents, "maxUsd", dollars);
  const calls = args.subagentCalls === undefined ? {} : subagentField(args.subagentCalls, "maxToolCalls", callCount);
  const types = { ...spend.types };
  for (const [type, entry] of Object.entries(calls.types || {})) types[type] = { ...types[type], ...entry };
  const most = args.maxSubagents === undefined ? {} : { maxPerSession: args.maxSubagents === "off" ? null : callCount(args.maxSubagents, "subagents, such as 20") };
  return { ...spend, ...calls, ...most, types };
}

function printSubagents(limits) {
  const rows = [["each subagent", limits], ...Object.entries(limits?.types || {})].filter(([, row]) => row?.maxUsd != null || row?.maxToolCalls != null);
  if (!rows.length && limits?.maxPerSession == null) return;
  console.log("\nSubagent limits");
  for (const [name, row] of rows) {
    console.log(`  ${name.padEnd(26)} ${[row.maxUsd == null ? "" : `${usd(row.maxUsd)} with API keys`, row.maxToolCalls == null ? "" : `${row.maxToolCalls} tool calls in Claude Code`].filter(Boolean).join(", ")}`);
  }
  if (limits.maxPerSession != null) console.log(`  ${"each session".padEnd(26)} ${limits.maxPerSession} subagents in 24 hours, in Claude Code`);
}

// The edit one command makes, given the settings it applies to.
export function budgetEdit(args, live, now = new Date()) {
  if (args.total !== undefined) {
    if (args._[1]) throw new Error(`Give an agent or --total, not both\n\n${BUDGET_USAGE}`);
    return { totalDailyUsd: args.total === "off" ? null : dollars(args.total) };
  }
  const [, agent, action, extra] = args._;
  if (!agent) return null;
  if (!validAgentName(agent)) throw new Error(`"${agent}" is not a valid agent name. Use up to 48 letters, digits, dots, dashes or underscores.`);
  if (action === undefined || extra !== undefined) throw new Error(BUDGET_USAGE);
  const set = (entry) => ({ agents: { [agent]: entry } });
  if (action === "off") return set(null);
  if (action === "pause" || action === "resume") return set({ paused: action === "pause" });
  if (!String(action).startsWith("+")) return set({ dailyUsd: dollars(action) });
  const entry = Object.hasOwn(live?.agents || {}, agent) ? live.agents[agent] : null;
  if (entry?.dailyUsd == null) throw new Error(`"${agent}" has no limit of its own yet. Set one first: ${SELF} budget ${agent} 2`);
  const day = now.toISOString().slice(0, 10);
  const already = entry.extra?.day === day ? entry.extra.usd : 0;
  return set({ extra: { day, usd: already + dollars(action.slice(1)) } });
}

function print({ agents, profiles, total }) {
  const line = (name, spent, limit, note) => console.log(`  ${name.padEnd(26)} ${usd(spent).padStart(9)} ${(limit == null ? "shared" : `of ${usd(limit)}`).padStart(12)}  ${note}`);
  console.log("Paid spend today (resets at midnight UTC)\n");
  for (const row of agents) line(row.agent, row.spentUsd, row.budgetUsd, [row.status === "ok" || row.status === "shared" ? "" : row.status, row.extraUsd ? `includes ${usd(row.extraUsd)} extra` : ""].filter(Boolean).join(", "));
  if (!agents.length) console.log("  No agent has spent anything or has a limit yet.");
  console.log("");
  for (const row of profiles.filter((item) => item.spentUsd > 0 || item.profile === "auto")) line(`shared, ${row.profile} profile`, row.spentUsd, row.budgetUsd, row.status === "ok" ? "" : row.status);
  line("all agents", total.spentUsd, total.budgetUsd, total.budgetUsd == null ? "no total limit" : total.status === "ok" ? "" : total.status);
}

// The proxy on this port, or null when nothing answers there.
async function running(config, pathName, body) {
  const headers = { "content-type": "application/json", ...(config.runtime.proxyApiKey ? { authorization: `Bearer ${config.runtime.proxyApiKey}` } : {}) };
  const where = `port ${config.runtime.port}`;
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${config.runtime.port}${pathName}`, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  } catch (err) {
    if (err.cause?.code === "ECONNREFUSED") return null;
    throw new Error(`The program on ${where} did not answer. Nothing was changed.`);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`The proxy on ${where} refused: ${data?.error?.message || `HTTP ${res.status}`}`);
  return data || {};
}

async function runAgentsAskCli(args) {
  const want = args._[2];
  if (want !== undefined && want !== "on" && want !== "off") throw new Error(`Usage: ${SELF} explain agents on|off`);
  const config = loadConfig({ port: args.port, local: args.local });
  const live = await running(config, "/api/config");
  const settings = (live || config).settings;
  if (want === undefined) return void console.log(`Questions from other agents are ${settings?.askInChat === true ? "on" : "off"}. Change it with: ${SELF} explain agents on|off`);
  if (live && settings?.askInChat === undefined) throw new Error(`The proxy on port ${config.runtime.port} is an older version without this setting. Restart it with this version, then run this again.`);
  const edit = { settings: { askInChat: want === "on" } };
  if (live) await running(config, "/api/config", edit);
  else saveLiveConfig(config, edit);
  console.log(want === "on"
    ? "Agents that use the proxy now ask in their chat before something that is hard to undo, or that would expose a key. Reply yes to go ahead.\nYour project is copied before they change it, so \"stingyroute undo\" can bring it back. That needs an agent on this computer that names its project folder.\nAn agent that runs with nobody watching stops at that question.\nNot covered yet: Gemini's own format, computer use, and direct subscription or OpenAI connections."
    : "Other agents no longer ask.");
}

export async function runExplainCli(args) {
  const want = args._[1];
  if (want === "agents") return runAgentsAskCli(args);
  if (want !== undefined && want !== "on" && want !== "off") throw new Error(`Usage: ${SELF} explain on|off, or ${SELF} explain agents on|off`);
  const config = loadConfig({ port: args.port, local: args.local });
  const live = await running(config, "/api/config");
  const settings = (live || config).settings;
  if (want === undefined) return void console.log(`Explain first is ${settings?.explainFirst === true ? "on" : "off"}. Change it with: ${SELF} explain on|off`);
  if (live && settings?.explainFirst === undefined) throw new Error(`The proxy on port ${config.runtime.port} is an older version without this setting. Restart it with this version, then run this again.`);
  const edit = { settings: { explainFirst: want === "on" } };
  if (live) await running(config, "/api/config", edit);
  else saveLiveConfig(config, edit);
  console.log(want === "on"
    ? "Explain first is on. Before Claude changes files, a popup says in plain words what will change.\nIt needs the Claude Code plugin of this version. Start a new Claude Code session to use it."
    : "Explain first is off.");
}

// The proxy adds spend and agents without hooks. Without it, the hooks' own notes are enough.
export async function runNowCli(args) {
  const config = loadConfig({ port: args.port, local: args.local });
  const live = await running(config, "/api/now").catch(() => null);
  const { printCards } = await import("./now.js");
  printCards(Array.isArray(live?.cards) ? live.cards : (await import("./hook.js")).readNow());
}

export async function runBudgetCli(args) {
  const config = loadConfig({ port: args.port, local: args.local });
  if (args.testAlert) {
    if (!config.runtime.alertWebhook) throw new Error("STINGYROUTE_ALERT_WEBHOOK is not set. Put your Slack, Discord or other webhook address in StingyRoute's .env file, then restart the proxy.");
    parseWebhook(config.runtime.alertWebhook);
    await sendAlert(config.runtime.alertWebhook, { event: "test", text: "StingyRoute: this is a test alert. Budget warnings will arrive here." });
    console.log("Test alert sent.");
    return;
  }
  const live = await running(config, "/api/config");
  if (live && !live.settings?.agentBudgets) throw new Error(`The program on port ${config.runtime.port} is not a StingyRoute proxy with agent budgets. Restart the proxy with this version, or pass its --port.`);
  const settings = (live || config).settings;
  const limits = subagentEdit(args);
  if (limits) {
    if (live && !settings.subagentLimits) throw new Error(`The proxy on port ${config.runtime.port} is an older version without subagent limits. Restart it with this version, then run this again.`);
    const merged = mergeSubagentLimits(settings.subagentLimits, limits);
    if (live) await running(config, "/api/config", { settings: { subagentLimits: limits } });
    else saveLiveConfig(config, { settings: { subagentLimits: limits } });
    console.log("Saved. It applies from the next tool call or request.");
    printSubagents(merged);
    if ([args.subagentCalls, args.maxSubagents].some((value) => value !== undefined && !/off$/.test(value))) console.log(`\nThis limit needs the Claude Code plugin of this version. To install or update it: ${SELF} setup`);
    return;
  }
  const edit = budgetEdit(args, settings.agentBudgets);
  if (edit) {
    // Checked here first, so a mistake reads the same with and without a running proxy.
    mergeAgentBudgets(settings.agentBudgets, edit);
    if (live) await running(config, "/api/config", { settings: { agentBudgets: edit } });
    else saveLiveConfig(config, { settings: { agentBudgets: edit } });
  }
  const overview = live ? (await running(config, "/health")).agentBudgets : budgetOverview(loadState(), config);
  print(overview);
  if (!edit) printSubagents(settings.subagentLimits);
  const agent = args._[1];
  if (edit?.agents?.[agent]?.dailyUsd != null) {
    console.log(`\nPoint the agent at http://127.0.0.1:${config.runtime.port}/a/${agent} (add /v1 for OpenAI-style clients), or send the header X-Stingy-Agent: ${agent}`);
  }
}
