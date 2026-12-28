// Limits for each subagent (settings.subagentLimits). The proxy enforces dollars, for API keys. Claude Code's hooks enforce
// tool calls, which also works on a subscription. No imports, because config.js and the hooks load this.
export const DEFAULT_SUBAGENT_LIMITS = Object.freeze({ maxUsd: null, maxToolCalls: null, maxPerSession: null, types: Object.freeze({}) });

const TYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_TYPES = 100;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const validSubagentType = (name) => TYPE_NAME.test(name) && !(name in Object.prototype);

function checkLimits(value, label) {
  const { maxUsd = null, maxToolCalls = null } = value;
  if (maxUsd !== null && !(typeof maxUsd === "number" && Number.isFinite(maxUsd) && maxUsd >= 0)) throw new Error(`${label}.maxUsd must be a non-negative number or null`);
  if (maxToolCalls !== null && !(Number.isInteger(maxToolCalls) && maxToolCalls >= 1 && maxToolCalls <= 100_000)) throw new Error(`${label}.maxToolCalls must be a whole number from 1 to 100000, or null`);
  return { maxUsd, maxToolCalls };
}

export function normalizeSubagentLimits(value) {
  const label = "settings.subagentLimits";
  if (value != null && !isObject(value)) throw new Error(`${label} must be an object`);
  const types = value?.types ?? {};
  if (!isObject(types)) throw new Error(`${label}.types must be an object`);
  const out = {};
  const seen = new Set();
  for (const [name, entry] of Object.entries(types)) {
    if (entry === null) continue;
    if (!validSubagentType(name)) throw new Error(`${label}: "${name}" is not a valid subagent type`);
    if (seen.has(name.toLowerCase())) throw new Error(`${label}.types names "${name}" twice`);
    seen.add(name.toLowerCase());
    if (!isObject(entry)) throw new Error(`${label}.types.${name} must be an object`);
    const limits = checkLimits(entry, `${label}.types.${name}`);
    if (limits.maxUsd !== null || limits.maxToolCalls !== null) out[name] = limits;
  }
  if (Object.keys(out).length > MAX_TYPES) throw new Error(`${label} holds at most ${MAX_TYPES} types`);
  const maxPerSession = value?.maxPerSession ?? null;
  if (maxPerSession !== null && !(Number.isInteger(maxPerSession) && maxPerSession >= 1 && maxPerSession <= 1000)) throw new Error(`${label}.maxPerSession must be a whole number from 1 to 1000, or null`);
  return { ...checkLimits(value || {}, label), maxPerSession, types: out };
}

// Settings with an edit applied: each type named in the edit is merged, whatever its capitals, and the others stay.
export function mergeSubagentLimits(live, edit) {
  if (edit == null) return normalizeSubagentLimits(live);
  if (!isObject(edit) || (edit.types != null && !isObject(edit.types))) throw new Error("settings.subagentLimits must be an object");
  const types = { ...live?.types };
  for (const [name, entry] of Object.entries(edit.types || {})) {
    const known = Object.keys(types).find((key) => key.toLowerCase() === name.toLowerCase());
    const before = known === undefined ? null : types[known];
    if (known !== undefined) delete types[known];
    types[name] = isObject(entry) ? { ...before, ...entry } : entry;
  }
  return normalizeSubagentLimits({ ...live, ...edit, types });
}

// The limit for one kind of subagent: its type's own, or else the one for every subagent. null is no limit.
export function subagentLimit(limits, type, field) {
  const wanted = String(type || "").toLowerCase();
  const own = wanted ? Object.entries(limits?.types || {}).find(([name]) => name.toLowerCase() === wanted)?.[1]?.[field] : null;
  return own ?? limits?.[field] ?? null;
}

// How a subagent hands in its result. Blocking these would throw its work away.
const REPORT_TOOLS = new Set(["SubagentHandback", "StructuredOutput", "SendMessage", "ReportFindings"]);
// Calls refused before the subagent is ended, so that it first gets the chance to report.
const REFUSALS_BEFORE_STOP = 3;
// A subagent can be resumed later. Its count starts again when it finishes, or after this long without a call.
const IDLE_MS = 30 * 60 * 1000;
// Claude Code reports no finish for a subagent that was ended here. Calls made side by side with the last one still arrive
// within this time, and anything later is a resumed subagent.
const ENDED_MS = 10 * 1000;
const KEEP_MS = 24 * 60 * 60 * 1000;
const KEEP_MAX = 200;

/**
 * Counts one tool call in the stored `entries`. Returns { entries, verdict }. The verdict is null, or
 * { warn } with a note for a subagent that is close to its limit, or { deny, stop } for one that has reached it.
 */
export function countToolCall(entries, { scope, session, agent, type, tool, limits, now }) {
  const max = subagentLimit(limits, type, "maxToolCalls");
  if (max === null || REPORT_TOOLS.has(tool)) return { entries, verdict: null };
  const kept = entries.filter((entry) => entry.scope !== scope && now - Number(entry.at || 0) <= KEEP_MS);
  const old = entries.find((entry) => entry.scope === scope);
  const fresh = !old || now - Number(old.at || 0) > IDLE_MS || (old.endedAt && now - old.endedAt > ENDED_MS);
  const entry = { scope, session, agent, type, calls: fresh ? 0 : old.calls, refused: fresh ? 0 : old.refused, at: now, ...(old?.hitAt ? { hitAt: old.hitAt, max: old.max } : {}) };
  let verdict = null;
  if (entry.calls >= max) {
    entry.refused += 1;
    entry.hitAt = now;
    entry.max = max;
    const stop = entry.refused > REFUSALS_BEFORE_STOP;
    if (stop) Object.assign(entry, { endedAt: now, untold: true });
    verdict = {
      deny: `StingyRoute: this subagent has reached its limit of ${max} tool ${max === 1 ? "call" : "calls"}. Do not call any more tools. Answer now with what you found, what you finished and what is still open.`,
      stop,
    };
  } else {
    entry.calls += 1;
    const left = max - entry.calls;
    // Early enough to finish an edit. Pointless when the whole limit is only a few calls.
    if (max >= 10 && left === Math.ceil(max / 5)) verdict = { warn: `StingyRoute: this subagent has ${left} of its ${max} tool calls left. Finish what matters most, leave no edit half done, and then report.` };
  }
  return { entries: [...kept, entry].slice(-KEEP_MAX), verdict };
}

// Counts a new subagent for its session. Returns { entries, deny }, with "" when it may start.
export function countSubagentStart(entries, { session, limits, now }) {
  const max = limits?.maxPerSession ?? null;
  if (max === null) return { entries, deny: "" };
  const scope = `${session}\nstarts`;
  const old = entries.find((entry) => entry.scope === scope);
  const kept = entries.filter((entry) => entry.scope !== scope && now - Number(entry.at || 0) <= KEEP_MS);
  const starts = (Array.isArray(old?.starts) ? old.starts : []).filter((at) => now - at <= KEEP_MS);
  const full = starts.length >= max;
  const entry = { scope, kind: "session", session, agent: "", type: "", starts: full ? starts : [...starts, now], at: now, ...(full ? { hitAt: now, max } : old?.hitAt ? { hitAt: old.hitAt, max: old.max } : {}) };
  return {
    entries: [...kept, entry].slice(-KEEP_MAX),
    deny: full ? `StingyRoute: this session has started ${max} ${max === 1 ? "subagent" : "subagents"} in the last 24 hours, which is its limit. Do the rest yourself without a new subagent. Only the user should raise the limit.` : "",
  };
}

// Subagents that were ended and whose caller has not been told yet. The main agent hears about all of them, and any
// other agent only about the one whose result it just got.
export const untoldEnds = (entries, { session, main, result }) => entries.filter((entry) => entry.untold && entry.session === session && (main || (result && entry.agent === result)));

export function endedNote(ended) {
  const names = ended.map((entry) => `${entry.type || "subagent"} ${entry.agent.slice(0, 12)} (limit ${entry.max})`).join(", ");
  return `StingyRoute ended ${ended.length === 1 ? "a subagent" : "subagents"} that reached the tool call limit and went on calling tools: ${names}. An ended subagent returns no report. Do not start the same work again in a new subagent. Do what is still needed yourself in small steps, and tell the user that the limit was reached. Only the user should raise it.`;
}

// A finished subagent starts from zero if it is resumed. One that hit its limit stays listed for the dashboard.
export function finishSubagent(entries, scope) {
  return entries.flatMap((entry) => (entry.scope !== scope ? [entry] : entry.hitAt ? [{ ...entry, calls: 0, refused: 0 }] : []));
}
