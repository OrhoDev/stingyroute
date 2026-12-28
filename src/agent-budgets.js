// Daily spend limits: one per named agent, one shared by everyone else on a profile, and one for all agents together.
// Spend is persisted in state.json, so a restart changes nothing here.
import { DEFAULT_AGENT_BUDGETS, isObject } from "./agent-budget-config.js";
import { takeNewStops } from "./agent-guard.js";
import { redactLogText } from "./redact.js";
import { budgetHolds, scheduleSave, spendDay } from "./state.js";

const dayOf = (now) => now.toISOString().slice(0, 10);

function agentEntry(config, agent) {
  const agents = config.settings?.agentBudgets?.agents || {};
  return Object.hasOwn(agents, agent) ? agents[agent] : null;
}

export const agentPaused = (config, agent) => agentEntry(config, agent)?.paused === true;

// The agent's own limit for today, or null when it shares the profile's.
function ownBudget(config, agent, now) {
  const entry = agentEntry(config, agent);
  if (entry?.dailyUsd == null) return null;
  return entry.dailyUsd + (entry.extra?.day === dayOf(now) ? entry.extra.usd : 0);
}

export function paidBudget(profile, config, routingMode) {
  const budget = profile.dailyBudgetUsd ?? config.runtime.dailyBudgetDefault;
  // A free-only profile stores dailyBudgetUsd 0 as a paid lock. Paid-only must not inherit that $0 cap.
  return routingMode === "paid-only" && Number(budget) === 0 ? config.runtime?.dailyBudgetDefault ?? budget : budget;
}

// What agents without a limit of their own have spent on a profile today.
function sharedSpend(day, config, profileName, now) {
  let spent = day.byProfile[profileName] || 0;
  for (const [agent, usd] of Object.entries(day.byProfileAgent?.[profileName] || {})) {
    if (ownBudget(config, agent, now) != null) spent -= usd;
  }
  return Math.max(0, spent);
}

// Every limit one request has to stay under.
export function budgetLimits({ state, config, profile, profileName, agent, routingMode, now = new Date() }) {
  const day = spendDay(state, now);
  const holds = [...budgetHolds()];
  const limits = [];
  const add = (kind, id, spent, budget, counts) => {
    const held = holds.filter(counts);
    limits.push({ kind, id, spent, budget, holds: held.length, reserved: held.reduce((sum, hold) => sum + hold.usd, 0) });
  };
  const own = ownBudget(config, agent, now);
  const shared = paidBudget(profile, config, routingMode);
  if (own != null) add("agent", agent, day.byAgent[agent] || 0, own, (hold) => hold.agent === agent);
  // A $0 profile is a lock on paid models, which an agent's own limit does not open.
  if (own == null || Number(shared) === 0) {
    add("profile", profileName, Math.max(day.byAgent[agent] || 0, sharedSpend(day, config, profileName, now)), shared,
      (hold) => hold.agent === agent || (hold.profile === profileName && ownBudget(config, hold.agent, now) == null));
  }
  const total = config.settings?.agentBudgets?.totalDailyUsd;
  if (total != null) add("total", "all agents", day.paidSpendUsd || 0, total, () => true);
  return limits;
}

// The limit that is used up, or null when only requests in flight can stand in the way.
export function spentLimit(args) {
  return budgetLimits(args).find((limit) => limit.spent >= limit.budget) || null;
}

// Next to others in flight, a request runs only when all of them fit under every limit at their highest cost.
export function overBudget({ worstUsd = Infinity, ...args }) {
  return budgetLimits(args).some((limit) => limit.spent >= limit.budget
    || (limit.holds > 0 && !(limit.spent + limit.reserved + worstUsd <= limit.budget)));
}

const usd = (value) => `$${Number(value).toFixed(2)}`;

export function limitMessage(limit) {
  if (limit?.kind === "agent") return `Daily paid budget exceeded: agent "${limit.id}" has used its ${usd(limit.budget)} for today, and no free provider is available.`;
  if (limit?.kind === "total") return `Daily paid budget exceeded: all agents together have used the ${usd(limit.budget)} for today, and no free provider is available.`;
  return "Daily paid budget exceeded and no free provider is available.";
}

export const pausedStop = (agent) => ({
  kind: "agent_paused",
  message: `StingyRoute paused the agent "${agent}". Its owner can resume it on the dashboard or with: stingyroute budget ${agent} resume`,
});

function status(spent, budget, alertAt) {
  if (budget == null) return "shared";
  return spent >= budget ? "stopped" : spent >= budget * alertAt ? "warning" : "ok";
}

// Today's figures for the dashboard, the CLI and the alerts.
export function budgetOverview(state, config, now = new Date()) {
  const day = spendDay(state, now);
  const settings = { ...DEFAULT_AGENT_BUDGETS, ...config.settings?.agentBudgets };
  const names = new Set([...Object.keys(settings.agents), ...Object.keys(day.byAgent)]);
  const agents = [...names].map((agent) => {
    const spentUsd = day.byAgent[agent] || 0;
    const budgetUsd = ownBudget(config, agent, now);
    const paused = agentPaused(config, agent);
    const extraUsd = budgetUsd == null ? 0 : budgetUsd - settings.agents[agent].dailyUsd;
    return { agent, spentUsd, budgetUsd, extraUsd, paused, status: paused ? "paused" : status(spentUsd, budgetUsd, settings.alertAt) };
  }).sort((a, b) => (b.budgetUsd != null) - (a.budgetUsd != null) || b.spentUsd - a.spentUsd || a.agent.localeCompare(b.agent));
  const profiles = Object.entries(config.profiles || {}).map(([profile, entry]) => {
    const spentUsd = sharedSpend(day, config, profile, now);
    const budgetUsd = entry.dailyBudgetUsd ?? config.runtime?.dailyBudgetDefault ?? null;
    return { profile, spentUsd, budgetUsd, status: status(spentUsd, budgetUsd, settings.alertAt) };
  });
  const totalUsd = settings.totalDailyUsd;
  return { agents, profiles, total: { spentUsd: day.paidSpendUsd || 0, budgetUsd: totalUsd, status: status(day.paidSpendUsd || 0, totalUsd, settings.alertAt) }, alertAt: settings.alertAt };
}

// Alerts due now. Each limit warns once and stops once a day, and again if it is raised and reached again.
export function dueAlerts(state, config, now = new Date()) {
  const { agents, profiles, total, alertAt } = budgetOverview(state, config, now);
  const day = spendDay(state, now);
  const rows = [
    ...agents.filter((row) => row.budgetUsd != null).map((row) => ({ ...row, scope: "agent", id: row.agent, label: `Agent "${row.agent}"` })),
    ...profiles.map((row) => ({ ...row, scope: "profile", id: row.profile, label: `Agents sharing the "${row.profile}" profile` })),
    { ...total, scope: "total", id: "total", label: "All agents together" },
  ];
  const alerts = [];
  for (const { scope, id, label, spentUsd, budgetUsd } of rows) {
    // Status can read "paused", so the figures decide.
    if (!(budgetUsd > 0) || spentUsd < budgetUsd * alertAt) continue;
    const level = spentUsd >= budgetUsd ? "stopped" : "warning";
    const key = `${scope}:${id}:${budgetUsd}`;
    day.alerts = isObject(day.alerts) ? day.alerts : {};
    if (day.alerts[key] === level || day.alerts[key] === "stopped") continue;
    day.alerts[key] = level;
    scheduleSave();
    const used = `${label} used ${usd(spentUsd)} of ${usd(budgetUsd)} today`;
    alerts.push({
      event: level === "stopped" ? "budget_stopped" : "budget_warning", scope, id, spentUsd, budgetUsd,
      text: level === "stopped" ? `StingyRoute: ${used}. Paid requests are stopped until midnight UTC or until you raise it.` : `StingyRoute: ${used} (${Math.floor((spentUsd / budgetUsd) * 100)}%).`,
    });
  }
  return alerts;
}

// The address to post to, or an error that never repeats it: whoever has the link can post with it.
export function parseWebhook(value) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    throw new Error("STINGYROUTE_ALERT_WEBHOOK is not a valid URL");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) throw new Error("STINGYROUTE_ALERT_WEBHOOK must start with https://");
  return url;
}

// Slack reads `text` and refuses some unknown fields, Discord reads `content`. Any other receiver gets everything.
function webhookBody(url, alert) {
  if (url.hostname === "hooks.slack.com") return { text: alert.text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]) };
  if (/(^|\.)discord(app)?\.com$/.test(url.hostname)) return { content: alert.text.slice(0, 1900), allowed_mentions: { parse: [] } };
  return alert;
}

export async function sendAlert(webhook, alert) {
  const url = parseWebhook(webhook);
  let res;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(webhookBody(url, alert)), redirect: "error", signal: AbortSignal.timeout(10_000) });
  } catch (err) {
    throw new Error(`the alert webhook could not be reached (${err.name === "TimeoutError" ? "timed out" : err.cause?.code || "connection failed"})`);
  }
  await res.body?.cancel();
  if (!res.ok) throw new Error(`the alert webhook answered HTTP ${res.status}`);
}

// Called after each request. Alerts are logged even without a webhook, and a failed one never affects a request.
export function raiseAlerts(state, config) {
  const alerts = dueAlerts(state, config);
  for (const stop of takeNewStops()) {
    alerts.push({ event: "agent_stopped", scope: "session", id: `${stop.client} ${stop.session}`, reason: stop.kind, text: `${stop.message} (${stop.client} session ${stop.session.slice(0, 8)}, agent ${stop.agent.slice(0, 12)})` });
  }
  for (const alert of alerts) {
    if (alert.scope !== "session") console.log(`[budget] ${redactLogText(alert.text)}`);
    if (config.runtime?.alertWebhook) sendAlert(config.runtime.alertWebhook, alert).catch((err) => console.error(`[budget] ${err.message}`));
  }
}
