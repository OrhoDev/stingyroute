// Prompt-cache TTL advice. For Anthropic lanes: 5m or 1h, from the idle gaps between turns, plus a report of what a
// resume after expiry cost. For the OpenAI Responses API: whether a 12h write could ever pay off.
// Advisory unless STINGYROUTE_TTL_APPLY=1, which only upgrades tools and system markers to 1h. It never changes
// content, headers or a marker that already says 1h. Held in memory, bounded, and no prompt text is kept.
//
// The rule everything here follows: reading a 5m entry restarts its 5 minutes even when the request says ttl "1h".
// So a TTL is chosen only when the entry has to be written again (first request, or after it expired) and is then
// held until the next such cold start.
import crypto from "node:crypto";
import { guardedReason } from "./auto-mode.js";
import { fallbackPrice, rateCard } from "./pricing.js";
import { redactLogText } from "./redact.js";
import { runtimeIdentity } from "./runtimes.js";
import { HEARTBEAT_CLIENTS } from "./wake.js";

const MINUTE = 60_000;
export const TTL_5M_MS = 5 * MINUTE;
export const TTL_1H_MS = 60 * MINUTE;
const LANE_MAX = 500;
const GAP_MAX = 20;
const STATS_ROWS = 50;
const REPORT_MAX = 20;
// A smaller shortfall is block rounding, not an expired entry.
const MIN_LOST_TOKENS = 1024;
// Gaps of 5 to 60 minutes needed before a main conversation counts as pausing regularly.
const RECURRING = 2;

export const COMPACT_NOTE = "The cache expired while this session was idle. After a long break, compacting before you continue (Claude Code: /compact) makes the rewrite smaller.";

// `gaps` is [{ ms, prompt }] oldest first, `prompt` being false for a request that answers tool calls.
export function classifyLane(gaps, { subagent = false, scheduled = false } = {}) {
  const advice = (ttl, reason) => ({ ttl, reason });
  if (scheduled) {
    // The wake interval is the last gap before a new prompt. Tool rounds inside one wake say nothing about it.
    const wake = gaps.findLast((gap) => gap.prompt);
    if (!wake) return advice("5m", "no_history");
    if (wake.ms <= TTL_5M_MS) return advice("5m", "scheduled_le_5m");
    return wake.ms <= TTL_1H_MS ? advice("1h", "scheduled_5_to_60m") : advice("5m", "scheduled_over_60m");
  }
  if (!gaps.length) return advice("5m", "no_history");
  const medium = gaps.filter((gap) => gap.ms > TTL_5M_MS && gap.ms <= TTL_1H_MS).length;
  const long = gaps.filter((gap) => gap.ms > TTL_1H_MS).length;
  if (subagent) {
    if (medium) return advice("1h", "subagent_pauses");
    return advice("5m", long ? "over_60m" : "subagent_no_pause");
  }
  if (medium >= RECURRING && medium >= long) return advice("1h", "recurring_5_to_60m");
  if (long && long >= medium) return advice("5m", "over_60m");
  return advice("5m", medium ? "single_gap" : "under_5m");
}

// Tools and system come first in the prefix, so a 1h marker there never follows a 5m one.
export function upgradeStablePrefix(body) {
  let out = body;
  for (const field of ["tools", "system"]) {
    const items = body?.[field];
    if (!Array.isArray(items)) continue;
    const next = items.map((item) => (item?.cache_control && typeof item.cache_control === "object" && item.cache_control.ttl !== "1h"
      ? { ...item, cache_control: { ...item.cache_control, ttl: "1h" } }
      : item));
    if (next.some((item, i) => item !== items[i])) out = { ...out, [field]: next };
  }
  return out;
}

// The markers of a request, in the places the API reads them from.
function markers(body) {
  const found = [];
  const visit = (item) => {
    if (!item || typeof item !== "object") return;
    if (item.cache_control && typeof item.cache_control === "object") found.push(item.cache_control);
    if (Array.isArray(item.content)) item.content.forEach(visit);
  };
  if (body?.cache_control) found.push(body.cache_control);
  for (const field of ["tools", "system", "messages"]) if (Array.isArray(body?.[field])) body[field].forEach(visit);
  return found;
}

function answersTools(body) {
  const last = Array.isArray(body?.messages) ? body.messages.at(-1) : null;
  return Array.isArray(last?.content) && last.content.some((part) => part?.type === "tool_result");
}

function scheduledLane(headers) {
  if (String(headers?.["x-stingyroute-role"] || "").trim().toLowerCase() === "heartbeat") return true;
  const found = runtimeIdentity(headers);
  return Boolean(found && !found.session && HEARTBEAT_CLIENTS.has(found.client));
}

const envFlag = (value) => /^(1|true|on|yes)$/i.test(String(value || "").trim());

export function createTtlAdvisor({ now = Date.now, env = process.env, log = console.log } = {}) {
  const lanes = new Map();
  let reports = [];
  const totals = { coldResumes: 0, coldResumeExtraUsd: 0 };
  const applying = () => envFlag(env.STINGYROUTE_TTL_APPLY);

  function laneFor(key, identity, mode) {
    const lane = lanes.get(key) || {
      mode, session: identity.session, agentId: identity.agentId, model: "", hasTools: false, generation: 0,
      lastAt: 0, touchedAt: 0, entryTtlMs: TTL_5M_MS, shortTtlMs: TTL_5M_MS, cached: 0, held: "5m", advice: { ttl: "5m", reason: "no_history" },
      gaps: [], blocked: false, turns: 0, cacheReadTokens: 0, cacheWriteTokens: 0, write5mTokens: 0, write1hTokens: 0,
    };
    lanes.delete(key);
    lanes.set(key, lane);
    while (lanes.size > LANE_MAX) lanes.delete(lanes.keys().next().value);
    return lane;
  }

  function reportColdResume(lane, { model, idleMs, lost, share1h, promptTokens }) {
    const card = rateCard(model, undefined, promptTokens);
    const flat = fallbackPrice();
    const price = card || { input: flat.input, cacheRead: flat.cacheRead, write5m: flat.input * 1.25, write1h: flat.input * 2 };
    const write = (price.write5m ?? price.input) * (1 - share1h) + (price.write1h ?? price.input) * share1h;
    const extraUsd = (lost * (write - price.cacheRead)) / 1_000_000;
    totals.coldResumes += 1;
    totals.coldResumeExtraUsd += extraUsd;
    reports = [{
      at: new Date(now()).toISOString(), session: lane.session, agentId: lane.agentId, model: redactLogText(model).slice(0, 120),
      idleMinutes: Math.round(idleMs / MINUTE), rewrittenTokens: lost, extraUsd, priceBasis: card ? "model" : "fallback",
      billing: lane.mode === "sub" ? "subscription" : "api", note: COMPACT_NOTE,
    }, ...reports].slice(0, REPORT_MAX);
    log(`[ttl-advisor] cold resume after ${Math.round(idleMs / MINUTE)}m: ${lost} tokens rewritten, about $${extraUsd.toFixed(4)} over a cache read${card ? "" : " (fallback price)"}. ${COMPACT_NOTE}`);
  }

  // Call when a request arrives. `key` names the lane. Returns null for a side call that shares a thread's name.
  function begin({ key, mode, headers = {}, body = {}, identity }) {
    const lane = laneFor(key, identity, mode);
    const model = String(body.model || "");
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (lane.hasTools && !hasTools && model !== lane.model) return null;
    lane.generation += 1;
    const generation = lane.generation;
    const startedAt = now();
    const prompt = !answersTools(body);
    const cold = !lane.lastAt || model !== lane.model || startedAt - lane.touchedAt >= lane.entryTtlMs;
    const gaps = lane.lastAt ? [...lane.gaps, { ms: startedAt - lane.lastAt, prompt }].slice(-GAP_MAX) : lane.gaps;
    const subagent = Boolean(identity.agentId || identity.agentType || identity.requestClass === "subagent" || identity.requestClass === "workflow");
    lane.advice = classifyLane(gaps, { subagent, scheduled: scheduledLane(headers) });
    if (cold) lane.held = lane.advice.ttl;
    const held = lane.held;
    const idleMs = startedAt - lane.touchedAt;
    const resumed = Boolean(lane.lastAt) && lane.model === model;
    let applied = false;
    // Auto-mode requests on the API-key route never report back here, but they do keep the lane's cache alive.
    if (guardedReason(body) === "safeguards") {
      if (cold) lane.entryTtlMs = lane.shortTtlMs = TTL_5M_MS;
      Object.assign(lane, { gaps, model, hasTools, lastAt: startedAt, touchedAt: startedAt });
    }

    return {
      cold,
      // Returns `sent` itself unless applying is on and this lane was given the 1h TTL at its last cold start.
      apply(sent) {
        if (held !== "1h" || lane.blocked || !applying() || guardedReason(sent)) return sent;
        const next = upgradeStablePrefix(sent);
        applied = next !== sent;
        return next;
      },
      // Not every model or gateway takes a 1h TTL.
      failed(status) {
        if (status === 400 && applied) lane.blocked = true;
      },
      // Call after a successful reply with its usage and the body that was sent.
      done(usage, sent) {
        if (lane.generation !== generation) return;
        const found = markers(sent);
        if (!found.length) return;
        const read = usage?.cache_read_input_tokens || 0;
        const write = usage?.cache_creation_input_tokens || 0;
        const write5m = usage?.cache_creation?.ephemeral_5m_input_tokens || 0;
        const write1h = usage?.cache_creation?.ephemeral_1h_input_tokens || 0;
        // A changed model or a shrunk history also rewrites, so only an expired lane of the same model counts.
        if (resumed && idleMs >= lane.shortTtlMs) {
          const lost = Math.min(write, Math.max(0, lane.cached - read));
          if (lost >= MIN_LOST_TOKENS) {
            reportColdResume(lane, { model, idleMs, lost, share1h: write1h ? write1h / (write1h + write5m) : 0, promptTokens: read + write + (usage?.input_tokens || 0) });
          }
        }
        lane.gaps = gaps;
        lane.model = model;
        lane.hasTools = hasTools;
        lane.lastAt = startedAt;
        lane.touchedAt = startedAt;
        // A 1h marker only counts when the entry was written with it. On a warm hit a 5m entry stays 5m.
        const hourWritten = usage?.cache_creation ? write1h > 0 : write > 0;
        const hour = found.some((marker) => marker.ttl === "1h") && (cold ? hourWritten : lane.entryTtlMs === TTL_1H_MS);
        lane.entryTtlMs = hour ? TTL_1H_MS : TTL_5M_MS;
        lane.shortTtlMs = hour && found.every((marker) => marker.ttl === "1h") ? TTL_1H_MS : TTL_5M_MS;
        lane.cached = read + write;
        lane.turns += 1;
        lane.cacheReadTokens += read;
        lane.cacheWriteTokens += write;
        lane.write5mTokens += write5m;
        lane.write1hTokens += write1h;
      },
    };
  }

  // A keep-warm ping read the entry, which restarts its lifetime.
  function touch(key, at) {
    const lane = lanes.get(key);
    if (lane) lane.touchedAt = at;
  }

  function stats() {
    const distribution = {};
    const rows = [];
    for (const lane of [...lanes.values()].reverse()) {
      if (!lane.turns) continue;
      const label = `${lane.advice.ttl} ${lane.advice.reason}`;
      distribution[label] = (distribution[label] || 0) + 1;
      if (rows.length >= STATS_ROWS) continue;
      rows.push({
        session: lane.session, agentId: lane.agentId, mode: lane.mode === "sub" ? "subscription" : "api",
        advice: lane.advice.ttl, reason: lane.advice.reason, held: lane.held, turns: lane.turns,
        cacheReadTokens: lane.cacheReadTokens, cacheWriteTokens: lane.cacheWriteTokens,
        write5mTokens: lane.write5mTokens, write1hTokens: lane.write1hTokens,
      });
    }
    return { applying: applying(), distribution, lanes: rows, ...totals, recentColdResumes: reports, openai: openAiRetentionStats() };
  }

  return { begin, touch, stats };
}

// OpenAI Responses API. A 12h write costs 2.5x base input against 1.25x for 30m, and upgrading valid 30m coverage
// bills a new write with no credit. One avoided miss does not repay that, so 12h is only worth it for a prefix that
// many sessions share and reuse across several gaps of 30 minutes to 12 hours. Nothing here changes a request.
const OPENAI_MAX = 200;
const SESSIONS_PER_PREFIX = 20;
const SHARED_GAPS = 3;
const prefixes = new Map();
const sessionTtls = new Map();
let warnings = [];

export function resetOpenAiRetention() {
  prefixes.clear();
  sessionTtls.clear();
  warnings = [];
}

const hash = (value) => crypto.createHash("sha256").update(JSON.stringify(value) ?? "").digest("hex").slice(0, 16);

function remember(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > OPENAI_MAX) map.delete(map.keys().next().value);
}

export function noteResponsesRequest(body, headers = {}, now = Date.now()) {
  if (!body || typeof body !== "object" || !/(^|\/)gpt-/i.test(String(body.model || ""))) return;
  const input = Array.isArray(body.input) ? body.input : [];
  const leading = input.findIndex((item) => item?.role !== "developer" && item?.role !== "system");
  const shared = [body.instructions || "", body.tools || [], input.slice(0, leading < 0 ? input.length : leading)];
  // Below 1,024 tokens (about 4 characters each) nothing is cached.
  if (JSON.stringify(shared).length < 4096) return;
  const prefix = hash([body.model, ...shared]);
  const session = hash(String(headers.session_id || headers["session-id"] || headers["x-stingyroute-session"] || body.prompt_cache_key || "")
    || input.find((item) => item?.role === "user") || "");

  const row = prefixes.get(prefix) || { model: redactLogText(String(body.model)).slice(0, 120), sessions: new Set(), lastAt: 0, longGaps: 0 };
  const gap = row.lastAt ? now - row.lastAt : 0;
  if (gap > 30 * MINUTE && gap <= 12 * TTL_1H_MS) row.longGaps += 1;
  row.lastAt = now;
  if (row.sessions.size < SESSIONS_PER_PREFIX) row.sessions.add(session);
  remember(prefixes, prefix, row);

  const ttl = body.prompt_cache_options?.ttl === "12h" ? "12h" : "30m";
  const before = sessionTtls.get(session);
  remember(sessionTtls, session, ttl);
  if (ttl === "12h" && before !== "12h") {
    warnings = [{
      at: new Date(now).toISOString(), model: row.model,
      note: before
        ? "This session moved from 30m to 12h retention. The new 12h write is billed with no credit for the 30m write."
        : "This session asks for 12h retention on the whole request, history included, at 2.5x instead of 1.25x.",
    }, ...warnings].slice(0, REPORT_MAX);
  }
}

export function openAiRetentionStats() {
  const advice = [...prefixes]
    .filter(([, row]) => row.sessions.size >= 2 && row.longGaps >= SHARED_GAPS)
    .map(([prefix, row]) => ({
      prefix, model: row.model, sessions: row.sessions.size, longGaps: row.longGaps,
      note: "Shared by several sessions and reused across long gaps: a 12h breakpoint on this prefix may pay off. Keep per-session history at 30m.",
    }));
  return { advice, warnings };
}
