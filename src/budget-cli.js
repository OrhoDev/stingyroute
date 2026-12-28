// `stingyroute budget`: shows and changes agent budgets, in the running proxy when there is one.
import { mergeAgentBudgets, validAgentName } from "./agent-budget-config.js";
import { budgetOverview, parseWebhook, sendAlert } from "./agent-budgets.js";
import { loadConfig, saveLiveConfig } from "./config.js";
import { SELF } from "./setup-cli.js";
import { loadState } from "./state.js";

export const BUDGET_USAGE = `Usage:
  ${SELF} budget                       Show today's spend and limits
  ${SELF} budget <agent> <dollars>     Daily limit for one agent
  ${SELF} budget <agent> +<dollars>    More for today only
  ${SELF} budget <agent> pause|resume  Refuse, or allow again, everything the agent sends
  ${SELF} budget <agent> off           Remove the agent's own limit
  ${SELF} budget --total <dollars|off> Daily limit for all agents together
  ${SELF} budget --test-alert          Send a test message to STINGYROUTE_ALERT_WEBHOOK`;

const usd = (value) => `$${Number(value || 0).toFixed(2)}`;

function dollars(text) {
  const match = /^\$?(\d+(?:\.\d+)?)$/.exec(String(text));
  if (!match) throw new Error(`"${text}" is not an amount in dollars, such as 2 or 0.50\n\n${BUDGET_USAGE}`);
  return Number(match[1]);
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
  const edit = budgetEdit(args, settings.agentBudgets);
  if (edit) {
    // Checked here first, so a mistake reads the same with and without a running proxy.
    mergeAgentBudgets(settings.agentBudgets, edit);
    if (live) await running(config, "/api/config", { settings: { agentBudgets: edit } });
    else saveLiveConfig(config, { settings: { agentBudgets: edit } });
  }
  const overview = live ? (await running(config, "/health")).agentBudgets : budgetOverview(loadState(), config);
  print(overview);
  const agent = args._[1];
  if (edit?.agents?.[agent]?.dailyUsd != null) {
    console.log(`\nPoint the agent at http://127.0.0.1:${config.runtime.port}/a/${agent} (add /v1 for OpenAI-style clients), or send the header X-Stingy-Agent: ${agent}`);
  }
}
