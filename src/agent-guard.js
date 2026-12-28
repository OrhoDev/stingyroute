// Per-agent and per-session spend caps and runaway breakers. Everything here is held in memory and bounded, so a
// restart clears it. The daily cap, which is persisted, still applies underneath.
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { redactLogText } from "./redact.js";
import { runtimeIdentity, runtimeLane, stingyrouteLane } from "./runtimes.js";
import { shapeStop, writeStop } from "./stop-shape.js";
import { subagentLimit } from "./subagent-limits.js";

export const DEFAULT_AGENT_GUARD = Object.freeze({
  // Paid API spend in USD. null is off.
  agentBudgetUsd: null,
  sessionBudgetUsd: null,
  // Breakers for one agent lane. 0 is off.
  maxRequestsPerMinute: 120,
  maxConsecutiveErrors: 25,
  maxLoopBlocks: 3,
  cooldownMinutes: 10,
});

const BUDGETS = new Set(["agentBudgetUsd", "sessionBudgetUsd"]);

export function normalizeAgentGuard(value) {
  const label = "settings.agentGuard";
  if (value != null && (typeof value !== "object" || Array.isArray(value))) throw new Error(`${label} must be an object`);
  const out = { ...DEFAULT_AGENT_GUARD };
  for (const name of Object.keys(out)) {
    const next = value?.[name];
    if (next === undefined) continue;
    if (BUDGETS.has(name)) {
      if (next !== null && !(typeof next === "number" && Number.isFinite(next) && next >= 0)) {
        throw new Error(`${label}.${name} must be a non-negative number or null`);
      }
    } else if (!(Number.isInteger(next) && next >= 0 && next <= 100_000)) {
      throw new Error(`${label}.${name} must be a whole number from 0 to 100000`);
    }
    out[name] = next;
  }
  return out;
}

export const LANE_MAX = 500;
export const SESSION_MAX = 200;
const STOP_MAX = 50;
const RATE_WINDOW_MS = 60 * 1000;
const LOOP_WINDOW_MS = 10 * 60 * 1000;
// Statuses that mean the request itself is broken, so sending it again cannot help. Rate limits and outages are not counted.
const CLIENT_ERRORS = new Set([400, 413, 422]);

const lanes = new Map();
const sessions = new Map();
let stops = [];
// The lane of the request being handled, so spend and loop blocks recorded deep in the router reach it.
const context = new AsyncLocalStorage();

export function resetAgentGuard() {
  lanes.clear();
  sessions.clear();
  stops = [];
}

export const withAgentContext = (run) => context.run({ lane: null, loopBlocks: 0 }, run);

export function agentGuardSizes() {
  return { lanes: lanes.size, sessions: sessions.size, stops: stops.length };
}

const header = (headers, name) => String(headers?.[name] || "").trim();

function parseObject(text) {
  try {
    const value = JSON.parse(String(text || ""));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function claudeIdentity(headers, body) {
  let session = header(headers, "x-claude-code-session-id");
  const agent = header(headers, "x-claude-code-agent-id");
  if (!session) {
    const userId = String(body?.metadata?.user_id || "");
    session = String(parseObject(userId).session_id || "") || /session_([0-9a-f-]{36})/.exec(userId)?.[1] || "";
  }
  return session ? { client: "claude", session, agent: agent || "main" } : null;
}

function codexIdentity(headers, body) {
  const meta = { ...parseObject(header(headers, "x-codex-turn-metadata")), ...body?.client_metadata };
  const parent = header(headers, "x-codex-parent-thread-id");
  const cacheKey = typeof body?.prompt_cache_key === "string" ? body.prompt_cache_key : "";
  const session = header(headers, "session-id") || header(headers, "session_id") || String(meta.session_id || "");
  const thread = header(headers, "thread-id") || header(headers, "thread_id") || String(meta.thread_id || "");
  const role = header(headers, "x-openai-subagent");
  // A spawned thread rolls up into its parent, so it shares that session's cap but trips on its own.
  if (parent) return { client: "codex", session: parent, agent: thread || (cacheKey !== parent && cacheKey) || role || "subagent" };
  const root = session || cacheKey || thread;
  if (!root) return null;
  return { client: "codex", session: root, agent: (thread !== root && thread) || role || "main" };
}

// null when the client names no session, in which case only the daily cap applies.
export function laneFor(headers, body) {
  let identity = runtimeLane(headers) || claudeIdentity(headers, body) || codexIdentity(headers, body) || stingyrouteLane(headers);
  // A runtime without a session header may still send prompt_cache_key. Its lane is then named for it, not for Codex.
  const client = identity?.client === "codex" ? runtimeIdentity(headers)?.client : "";
  if (client) identity = { ...identity, client };
  if (!identity) return null;
  const session = identity.session.slice(0, 200);
  const agent = identity.agent.slice(0, 200);
  const sessionKey = JSON.stringify([identity.client, session]);
  // Claude Code names the type only with CLAUDE_CODE_GATEWAY_HINT_HEADERS=1.
  const type = agent === "main" ? "" : header(headers, "x-claude-code-agent-type") || header(headers, "x-openai-subagent") || header(headers, "x-stingyroute-role");
  return { client: identity.client, session, agent, type: type.slice(0, 80), sessionKey, key: JSON.stringify([identity.client, session, agent]) };
}

// A lane for a client that names no session, keyed by an id the caller derives from the conversation.
export function conversationLane(client, session) {
  const sessionKey = JSON.stringify([client, session]);
  return { client, session, agent: "main", sessionKey, key: JSON.stringify([client, session, "main"]) };
}

// Stable for the life of one agent, including across compaction, which rewrites the opening message.
export function laneSessionId(headers, body) {
  const lane = laneFor(headers, body);
  return lane ? crypto.createHash("sha256").update(lane.key).digest("hex").slice(0, 32) : "";
}

function touch(map, key, max, create) {
  const entry = map.get(key) || create();
  map.delete(key);
  map.set(key, entry);
  while (map.size > max) map.delete(map.keys().next().value);
  return entry;
}

const laneState = (lane) => touch(lanes, lane.key, LANE_MAX, () => ({
  spentUsd: 0, times: [], loops: [], errors: 0, trip: null, session: null,
}));

const sessionState = (lane) => touch(sessions, lane.sessionKey, SESSION_MAX, () => ({ spentUsd: 0 }));

const usd = (value) => `$${value.toFixed(value < 0.01 ? 6 : 2)}`;

function budgetStop(lane, config, state, session) {
  if (config.sessionBudgetUsd != null && session.spentUsd >= config.sessionBudgetUsd) {
    return {
      kind: "session_budget",
      message: `StingyRoute stopped this session: it reached its spend cap of ${usd(config.sessionBudgetUsd)} (spent ${usd(session.spentUsd)}). Raise settings.agentGuard.sessionBudgetUsd or start a new session.`,
    };
  }
  const subagentUsd = lane.agent === "main" ? null : subagentLimit(config.subagentLimits, lane.type, "maxUsd");
  if (subagentUsd != null && state.spentUsd >= subagentUsd) {
    return {
      kind: "subagent_budget",
      message: `StingyRoute stopped this subagent: it reached its spend cap of ${usd(subagentUsd)} (spent ${usd(state.spentUsd)}). Other agents are not affected. Raise it with "stingyroute budget --subagents <dollars>" or on the dashboard.`,
    };
  }
  if (config.agentBudgetUsd != null && state.spentUsd >= config.agentBudgetUsd) {
    return {
      kind: "agent_budget",
      message: `StingyRoute stopped this agent: it reached its spend cap of ${usd(config.agentBudgetUsd)} (spent ${usd(state.spentUsd)}). Other agents are not affected. Raise settings.agentGuard.agentBudgetUsd to continue.`,
    };
  }
  return null;
}

// Stops not reported yet. A spent spend cap or a tripped breaker is reported once per agent.
export function takeNewStops() {
  const fresh = stops.filter((row) => !row.reported);
  for (const row of fresh) row.reported = true;
  return fresh;
}

// Lists a stop decided elsewhere on the dashboard. A request naming no session has no lane to list.
export const noteStop = (lane, stop, now = Date.now()) => (lane ? note(lane, stop, now) : stop);

// Failed tool results at the end of the history, since the last message the user typed. Only Anthropic marks them.
function trailingToolErrors(body) {
  let count = 0;
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role !== "user") continue;
    const content = messages[i].content;
    const results = Array.isArray(content) ? content.filter((block) => block?.type === "tool_result") : [];
    if (!results.length) break;
    for (let at = results.length - 1; at >= 0; at -= 1) {
      if (results[at].is_error !== true) return count;
      count += 1;
    }
  }
  return count;
}

function note(lane, stop, now) {
  const old = stops.find((row) => row.key === lane.key && row.kind === stop.kind);
  const row = {
    key: lane.key,
    kind: stop.kind,
    message: stop.message,
    client: lane.client,
    session: redactLogText(lane.session).slice(0, 80),
    agent: redactLogText(lane.agent).slice(0, 80),
    count: (old?.count || 0) + 1,
    at: now,
    until: stop.until ?? null,
    reported: Boolean(old?.reported),
  };
  stops = [row, ...stops.filter((other) => other !== old)].slice(0, STOP_MAX);
  if (!old) console.log(`[agent-guard] ${stop.kind} | ${row.client} ${row.session.slice(0, 8)} ${row.agent.slice(0, 12)}`);
  return { ...stop, first: !old };
}

function trip(state, config, now, kind, reason) {
  state.trip = {
    kind,
    until: now + config.cooldownMinutes * 60_000,
    message: `StingyRoute stopped this agent: ${reason}. Other agents are not affected. It is allowed again in ${config.cooldownMinutes} minutes.`,
  };
  return state.trip;
}

function breakerStop(state, config, body, now) {
  if (state.trip) {
    if (now < state.trip.until) return state.trip;
    state.trip = null;
  }
  state.times = state.times.filter((at) => now - at < RATE_WINDOW_MS);
  if (config.maxRequestsPerMinute && state.times.length >= config.maxRequestsPerMinute) {
    state.times = [];
    return trip(state, config, now, "runaway_rate", `it sent more than ${config.maxRequestsPerMinute} requests in a minute`);
  }
  const failed = config.maxConsecutiveErrors ? trailingToolErrors(body) : 0;
  if (failed && failed >= config.maxConsecutiveErrors) {
    // Read from the history itself, so it clears as soon as the user says something new.
    return { kind: "tool_errors", message: `StingyRoute stopped this agent: its last ${failed} tool calls all failed. Fix the cause, then send a new message.` };
  }
  return null;
}

/**
 * Decides whether one request may go ahead. Returns null, or the stop to answer with.
 * `paid` requests are also checked against the spend caps. Subscription turns cost no API money.
 * `classifier` requests are the client's own safety checks: a breaker must not answer in the classifier's place.
 */
export function admitAgent(lane, { body, settings, res, paid = false, classifier = false, now = Date.now() }) {
  const store = context.getStore();
  if (!lane) return null;
  const config = { ...DEFAULT_AGENT_GUARD, ...settings?.agentGuard, subagentLimits: settings?.subagentLimits };
  const state = laneState(lane);
  const session = sessionState(lane);
  state.session = session;
  if (store) store.lane = { lane, state, config };
  const stop = (classifier ? null : breakerStop(state, config, body, now)) || (paid ? budgetStop(lane, config, state, session) : null);
  if (stop) return note(lane, stop, now);
  if (classifier) return null;
  // A stop with no timer is over once a request of this lane passes the same check.
  for (const row of stops) {
    if (row.key === lane.key && row.until == null && (paid || row.kind === "tool_errors" || row.kind === "visual_loop")) row.lifted = true;
  }
  state.times.push(now);
  res?.once("finish", () => {
    if (res.statusCode < 300) state.errors = 0;
    else if (CLIENT_ERRORS.has(res.statusCode)) state.errors += 1;
    if (!config.maxConsecutiveErrors || state.errors < config.maxConsecutiveErrors) return;
    trip(state, config, Date.now(), "request_errors", `${state.errors} requests in a row were rejected as invalid`);
    state.errors = 0;
  });
  return null;
}

// Whether the lane has used up a spend cap, for paths that have somewhere free to go instead.
export function overAgentBudget(lane, settings) {
  if (!lane) return false;
  const config = { ...DEFAULT_AGENT_GUARD, ...settings?.agentGuard, subagentLimits: settings?.subagentLimits };
  return Boolean(budgetStop(lane, config, laneState(lane), sessionState(lane)));
}

export function chargeCurrentLane(costUsd) {
  const current = context.getStore()?.lane;
  if (!current || !(costUsd > 0)) return;
  current.state.spentUsd += costUsd;
  current.state.session.spentUsd += costUsd;
}

// The loop or compaction guard answered this request itself. Enough of those in a row becomes a hard stop.
export function noteLaneLoop(now = Date.now()) {
  const current = context.getStore()?.lane;
  if (!current?.config.maxLoopBlocks) return;
  const { state, config } = current;
  state.loops = [...state.loops.filter((at) => now - at < LOOP_WINDOW_MS), now];
  if (state.loops.length < config.maxLoopBlocks) return;
  state.loops = [];
  trip(state, config, now, "runaway_loop", `the loop guard had to answer it ${config.maxLoopBlocks} times`);
}

export function agentGuardSnapshot(now = Date.now()) {
  return {
    stops: stops.map(({ key, at, until, lifted, reported, ...row }) => ({
      ...row,
      at: new Date(at).toISOString(),
      active: !lifted && (until == null || until > now),
    })),
  };
}

// 429 with x-should-retry: false, so neither Claude Code nor an unattended watchdog keeps trying.
export function sendStop(res, stop, shape) {
  if (res.destroyed || res.headersSent) return;
  const shaped = shapeStop(res.req?.headers, stop, shape);
  if (shaped) return writeStop(res, shaped);
  const payload = JSON.stringify(shape === "anthropic"
    ? { type: "error", error: { type: "rate_limit_error", message: stop.message } }
    : { error: { type: "budget_exceeded", code: `stingyroute_${stop.kind}`, message: stop.message } });
  res.writeHead(429, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    "x-should-retry": "false",
  });
  res.end(payload);
}
