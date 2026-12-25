// Output tokens cost several times fresh input and far more than cache reads, so they get their own telemetry.
// Totals are kept in state.json. Per-session rows are held in memory and bounded.
import { redactLogText } from "./redact.js";
import { replyCost } from "./pricing.js";

export const OUTPUT_ROW_MAX = 50;
// A spike is a large reply that is also far above what this agent usually produces.
export const SPIKE_MIN_TOKENS = 2000;
export const SPIKE_FACTOR = 3;
export const SPIKE_MIN_PRIOR_TURNS = 3;

const rows = new Map();

export function resetOutputRows() {
  rows.clear();
}

export function emptyOutput() {
  return { turns: 0, inputTokens: 0, outputTokens: 0, outputUsd: 0, totalUsd: 0, spikes: 0 };
}

function add(target, turn) {
  target.turns += 1;
  target.inputTokens += turn.inputTokens;
  target.outputTokens += turn.outputTokens;
  target.outputUsd += turn.outputUsd;
  target.totalUsd += turn.totalUsd;
  target.spikes += turn.spike ? 1 : 0;
}

// `identity` comes from fleetIdentity and may be null. `turn.inputTokens` is uncached input only.
export function recordOutputTurn(totals, identity, turn, { providers, fallback } = {}) {
  const count = (value) => Math.max(0, Number(value) || 0);
  const tokens = {
    inputTokens: count(turn.inputTokens),
    cacheReadTokens: count(turn.cacheReadTokens),
    cacheWriteTokens: count(turn.cacheWriteTokens),
    outputTokens: count(turn.outputTokens),
  };
  // A reply without usage says nothing.
  const input = tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
  if (!input && !tokens.outputTokens) return null;
  const cost = replyCost({ ...tokens, model: turn.model, isFree: turn.isFree, providers, fallback });
  const key = identity ? `${identity.session}|${identity.agentId || identity.agentType || identity.requestClass || "main"}` : "";
  let row = null;
  if (key) {
    row = rows.get(key) || { session: identity.session, agent: identity.agentType || identity.requestClass || "main", agentId: identity.agentId, maxOutputTokens: 0, ...emptyOutput() };
    rows.delete(key);
    rows.set(key, row);
    while (rows.size > OUTPUT_ROW_MAX) rows.delete(rows.keys().next().value);
    row.model = redactLogText(String(turn.model || "")).slice(0, 200);
  }
  const spike = Boolean(row && row.turns >= SPIKE_MIN_PRIOR_TURNS && tokens.outputTokens >= SPIKE_MIN_TOKENS
    && tokens.outputTokens > SPIKE_FACTOR * (row.outputTokens / row.turns));
  const record = { inputTokens: input, outputTokens: tokens.outputTokens, spike, ...cost };
  if (row) {
    add(row, record);
    row.maxOutputTokens = Math.max(row.maxOutputTokens, tokens.outputTokens);
  }
  add(totals, record);
  return record;
}

const withShares = (value) => ({
  ...value,
  outputPerInput: value.inputTokens ? value.outputTokens / value.inputTokens : null,
  outputCostShare: value.totalUsd ? value.outputUsd / value.totalUsd : null,
});

// Costliest output first.
export function outputStats(totals) {
  return {
    totals: withShares({ ...emptyOutput(), ...totals }),
    sessions: [...rows.values()].map(withShares).sort((a, b) => b.outputUsd - a.outputUsd || b.outputTokens - a.outputTokens),
  };
}
