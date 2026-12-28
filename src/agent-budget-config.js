// Settings for agent budgets. No imports, because config.js loads this before the spend records exist.
export const DEFAULT_AGENT_BUDGETS = Object.freeze({ totalDailyUsd: null, alertAt: 0.8, agents: Object.freeze({}) });

const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const MAX_AGENTS = 200;

export const validAgentName = (name) => AGENT_NAME.test(name) && !(name in Object.prototype);

export const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isUsd = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function normalizeAgentBudgets(value) {
  const label = "settings.agentBudgets";
  if (value != null && !isObject(value)) throw new Error(`${label} must be an object`);
  const { totalDailyUsd = null, alertAt = 0.8, agents = {} } = value || {};
  if (totalDailyUsd !== null && !isUsd(totalDailyUsd)) throw new Error(`${label}.totalDailyUsd must be a non-negative number or null`);
  if (!(typeof alertAt === "number" && alertAt > 0 && alertAt <= 1)) throw new Error(`${label}.alertAt must be a number above 0 and up to 1`);
  if (!isObject(agents)) throw new Error(`${label}.agents must be an object`);
  const out = {};
  for (const [name, entry] of Object.entries(agents)) {
    // null removes an agent, so an edit can send only what changed.
    if (entry === null) continue;
    if (!validAgentName(name)) throw new Error(`${label}: "${name}" is not a valid agent name. Use up to 48 letters, digits, dots, dashes or underscores.`);
    if (!isObject(entry)) throw new Error(`${label}.agents.${name} must be an object`);
    const { dailyUsd = null, paused = false, extra = null } = entry;
    if (dailyUsd !== null && !isUsd(dailyUsd)) throw new Error(`${label}.agents.${name}.dailyUsd must be a non-negative number or null`);
    if (typeof paused !== "boolean") throw new Error(`${label}.agents.${name}.paused must be true or false`);
    if (extra !== null && !(isObject(extra) && isUsd(extra.usd) && /^\d{4}-\d\d-\d\d$/.test(extra.day))) throw new Error(`${label}.agents.${name}.extra must hold a day and an amount`);
    if (dailyUsd === null && !paused) continue;
    out[name] = { dailyUsd, paused, ...(extra && dailyUsd !== null ? { extra: { day: extra.day, usd: extra.usd } } : {}) };
  }
  if (Object.keys(out).length > MAX_AGENTS) throw new Error(`${label} holds at most ${MAX_AGENTS} agents`);
  return { totalDailyUsd, alertAt, agents: out };
}

// Settings with an edit applied: each agent named in the edit is merged, and the others stay.
export function mergeAgentBudgets(live, edit) {
  if (edit == null) return normalizeAgentBudgets(live);
  if (!isObject(edit) || (edit.agents != null && !isObject(edit.agents))) throw new Error("settings.agentBudgets must be an object");
  const agents = { ...live?.agents };
  for (const [name, entry] of Object.entries(edit.agents || {})) {
    agents[name] = isObject(entry) && isObject(agents[name]) ? { ...agents[name], ...entry } : entry;
  }
  return normalizeAgentBudgets({ ...live, ...edit, agents });
}
