// Anthropic prompt-cache keep-warm and adaptive 1h TTL for /v1/messages.
// While a session sits idle, its last cache-marked request is replayed with max_tokens: 1, which refreshes the 5 minute
// cache entry for the price of a read. Request bodies and auth headers are held in memory only, only while a timer is
// armed, and are never logged or written to disk.
import { requestUpstream, readStream } from "./adapters/http.js";
import { DEFAULT_CACHE_KEEP_WARM } from "./config.js";
import { fleetIdentity } from "./fleet.js";
import { prefixFingerprint } from "./state.js";
import { redactLogText } from "./redact.js";
import { guardedReason } from "./auto-mode.js";
import { createTtlAdvisor } from "./ttl-advisor.js";

const CACHE_TTL_MS = 5 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PING_TIMEOUT_MS = 30_000;
// How soon to look again when a ping has to wait for a paid request to finish.
const BUSY_RETRY_MS = 5000;
// The request never reached the provider, so it cannot be billed.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const MAX_ARMED = 16;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const MAX_ARMED_BYTES = 64 * 1024 * 1024;
const MAX_LANES = 200;
const STATS_ROWS = 50;
// The same floor as the Cache Bust X-Ray: a smaller shortfall is block rounding, not an expired entry.
const MIN_LOST_TOKENS = 1024;
const SIDE_CLASSES = new Set(["auxiliary", "compaction"]);

// Every cache_control marker in the positions the API reads them from. Tool inputs that happen to contain the same
// key are data, so they are not visited.
function mapMarkers(body, fn) {
  const block = (item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    let next = item;
    if (item.cache_control && typeof item.cache_control === "object") {
      const marker = fn(item.cache_control);
      if (marker !== item.cache_control) next = { ...next, cache_control: marker };
    }
    if (Array.isArray(item.content)) {
      const content = list(item.content);
      if (content !== item.content) next = { ...next, content };
    }
    return next;
  };
  const list = (items) => {
    if (!Array.isArray(items)) return items;
    const next = items.map(block);
    return next.some((item, i) => item !== items[i]) ? next : items;
  };
  let out = body;
  const set = (name, value) => {
    if (value !== body[name]) out = { ...out, [name]: value };
  };
  if (body.cache_control && typeof body.cache_control === "object") set("cache_control", fn(body.cache_control));
  set("tools", list(body.tools));
  set("system", list(body.system));
  set("messages", list(body.messages));
  return out;
}

function markers(body) {
  const found = [];
  mapMarkers(body, (marker) => {
    found.push(marker);
    return marker;
  });
  return found;
}

// Returns `body` itself when there is nothing to promote. All markers move together, because the API rejects a longer
// TTL that follows a shorter one.
export function promoteTtl(body) {
  return mapMarkers(body, (marker) => (marker.ttl === "1h" ? marker : { ...marker, ttl: "1h" }));
}

// Splits a JSON object into its top-level members without re-serializing any of them.
function members(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") {
      depth += 1;
      if (depth === 1) start = i + 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) {
        out.push(text.slice(start, i));
        break;
      }
    } else if (char === "," && depth === 1) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return out;
}

// The bytes of the warming request: max_tokens 1, no streaming, and everything else exactly as it was sent. Parsing
// and serializing again could round large numbers in old turns, which would miss the cache.
export function pingPayload(text) {
  const out = [];
  for (const member of members(text)) {
    const key = /^\s*("(?:[^"\\]|\\.)*")/.exec(member)?.[1];
    if (!key) continue;
    const name = JSON.parse(key);
    if (name === "stream") continue;
    out.push(name === "max_tokens" ? '"max_tokens":1' : member);
  }
  return `{${out.join(",")}}`;
}

function samePrefix(before, after) {
  return before.model === after.model && before.system === after.system && before.tools === after.tools
    && before.messages.every((hash, i) => after.messages[i] === hash);
}

export function createKeepWarm({ getSettings, now = Date.now, ttlMs = CACHE_TTL_MS, log = console.log } = {}) {
  // Per-thread bookkeeping and counters. No bodies or headers.
  const lanes = new Map();
  // Threads with a pending timer or ping, holding the request to replay.
  const armed = new Map();
  let armedBytes = 0;
  let closed = false;
  const totals = { keepWarmPings: 0, cacheReadTokens: 0, cacheWriteTokens: 0, adaptiveTtlPromotions: 0 };
  // Watches every Anthropic turn, keep-warm on or off.
  const advisor = createTtlAdvisor({ now, log });

  const settings = () => getSettings?.() || DEFAULT_CACHE_KEEP_WARM;
  const covers = (mode, current = settings()) => (mode === "sub" ? current.subscription === true : current.enabled === true);

  // Reports the outcome of a sent ping exactly once. Without usage, `billed` says whether it may still cost money.
  function settle(entry, usage, billed) {
    if (!entry.sent) return;
    entry.sent = false;
    entry.onSettled?.(usage, billed);
  }

  // Cancels the timer and any ping in flight, and lets go of the request.
  function disarm(key) {
    const entry = armed.get(key);
    if (!entry) return;
    armed.delete(key);
    armedBytes -= entry.bytes;
    clearTimeout(entry.timer);
    entry.abort?.abort();
    // A cancelled ping was already on its way, so the provider may bill it.
    settle(entry, null, true);
  }

  function stop(key, lane, reason) {
    disarm(key);
    lane.stoppedReason = reason;
  }

  function laneFor(key, identity, mode) {
    const lane = lanes.get(key) || {
      mode, session: identity.session, agentId: identity.agentId,
      generation: 0, model: "", hasTools: false, last: null, promoted: false, hourActive: false, promotionBlocked: false,
      pings: 0, promotions: 0, stoppedReason: "",
    };
    lanes.delete(key);
    lanes.set(key, lane);
    while (lanes.size > MAX_LANES) {
      const oldest = lanes.keys().next().value;
      disarm(oldest);
      lanes.delete(oldest);
    }
    return lane;
  }

  function schedule(key, lane, delay) {
    const entry = armed.get(key);
    if (!entry) return;
    entry.timer = setTimeout(() => {
      ping(key, lane, entry).catch((err) => {
        if (armed.get(key) === entry) stop(key, lane, "error");
        log(`[keep-warm] ping failed: ${redactLogText(err?.message || err)}`);
      });
    }, delay);
    entry.timer.unref?.();
  }

  async function ping(key, lane, entry) {
    if (armed.get(key) !== entry) return;
    const current = settings();
    if (!covers(lane.mode, current)) return stop(key, lane, "disabled");
    if (entry.pingCount >= current.maxPings) return stop(key, lane, "max_pings");
    // After a suspended machine the entry is already gone, and a ping would only pay to write it again.
    if (now() - entry.touchedAt >= ttlMs) return stop(key, lane, "expired");
    const blocked = entry.allow?.();
    if (blocked === "busy") return schedule(key, lane, Math.min(BUSY_RETRY_MS, current.intervalMs));
    if (blocked) return stop(key, lane, blocked);

    const abort = new AbortController();
    entry.abort = abort;
    const sentAt = now();
    entry.pingCount += 1;
    lane.pings += 1;
    totals.keepWarmPings += 1;
    entry.sent = true;
    entry.onSend?.();
    let status;
    let headers;
    let text;
    try {
      const { res } = await requestUpstream({ url: entry.url, headers: entry.headers, body: entry.payload, timeoutMs: PING_TIMEOUT_MS, signal: abort.signal });
      status = res.statusCode;
      headers = res.headers;
      text = await readStream(res);
    } catch (err) {
      // A new turn or a shutdown cancelled this ping.
      if (armed.get(key) !== entry) return;
      const refused = err.upstreamStatus && (err.upstreamStatus < 200 || err.upstreamStatus >= 300);
      settle(entry, null, !refused && !NOT_SENT.has(err.code));
      stop(key, lane, "network_error");
      log(`[keep-warm] stopped: ${redactLogText(err.code || err.message)}`);
      return;
    }
    if (armed.get(key) !== entry) return;
    entry.abort = null;
    entry.onResponse?.(headers);
    if (status < 200 || status >= 300) {
      settle(entry, null, false);
      stop(key, lane, `http_${status}`);
      log(`[keep-warm] stopped: HTTP ${status}`);
      return;
    }
    let usage = null;
    try {
      usage = JSON.parse(text).usage;
    } catch {
      // Treated as a miss below.
    }
    const read = usage?.cache_read_input_tokens || 0;
    totals.cacheReadTokens += read;
    totals.cacheWriteTokens += usage?.cache_creation_input_tokens || 0;
    settle(entry, usage || null, true);
    log(`[keep-warm] ping ${entry.pingCount}/${current.maxPings} | cached:${read}`);
    if (!read) return stop(key, lane, "cache_miss");
    advisor.touch(key, sentAt);
    entry.touchedAt = sentAt;
    if (entry.pingCount >= current.maxPings) return stop(key, lane, "max_pings");
    schedule(key, lane, current.intervalMs);
  }

  function arm(key, lane, request, bytes, startedAt, current) {
    armed.set(key, { ...request, bytes, pingCount: 0, touchedAt: startedAt, timer: null, abort: null, sent: false });
    armedBytes += bytes;
    while (armed.size > MAX_ARMED || armedBytes > MAX_ARMED_BYTES) {
      const oldest = armed.keys().next().value;
      stop(oldest, lanes.get(oldest) || {}, "evicted");
    }
    // The cache clock starts when the request is sent, not when a long reply ends.
    schedule(key, lane, Math.max(Math.min(current.intervalMs, 1000), current.intervalMs - (now() - startedAt)));
  }

  // Call when a /v1/messages request arrives. Cancels the pending ping of its thread and returns a handle for the
  // rest of the turn, or null when keep-warm has no business with this request.
  function begin({ mode, headers = {}, body = {} }) {
    if (closed) return null;
    const identity = fleetIdentity(headers, body);
    // Title and summary calls share the session but not the prefix, and are never worth keeping warm.
    if (!identity || SIDE_CLASSES.has(identity.requestClass)) return null;
    const own = String(headers["x-stingyroute-session"] || "").slice(0, 80);
    if (own) identity.session = redactLogText(own);
    const name = identity.agentId || identity.agentType || (identity.requestClass === "main" ? "" : identity.requestClass) || "main";
    const key = `${mode}|${identity.session}|${name}`;
    const current = settings();
    const advice = advisor.begin({ key, mode, headers, body, identity });
    if (!covers(mode, current)) {
      disarm(key);
      // Keep-warm is off for this traffic. The advisor still reports, and applies TTLs only when opted in.
      return advice && { promote: (sent) => advice.apply(sent), failed: (status) => advice.failed(status), done: (usage, { body: sent }) => advice.done(usage, sent) };
    }
    const lane = laneFor(key, identity, mode);
    const model = String(body.model || "");
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    // Without hint headers, a side call on a small model looks like the main thread except that it has no tools.
    if (lane.hasTools && !hasTools && model !== lane.model) return null;
    disarm(key);
    lane.generation += 1;
    const generation = lane.generation;
    const startedAt = now();
    // A later request on the same thread, or a shutdown, makes this turn stale.
    const stale = () => closed || lane.generation !== generation || lanes.get(key) !== lane;
    let promotedHere = false;

    return {
      // Returns the body to send: `sent` itself unless this thread has been moved to the 1h TTL. One policy owns the
      // markers of a request: the adaptive TTL once it has taken effect, the advisor until then.
      promote(sent) {
        if (guardedReason(sent)) return sent;
        // A warm 5m entry keeps its 5 minutes whatever the marker says, so the change waits for a cold write.
        if (lane.promoted && (!advice || advice.cold)) lane.hourActive = true;
        if (!settings().adaptiveTtl || !lane.hourActive) return advice ? advice.apply(sent) : sent;
        const next = promoteTtl(sent);
        promotedHere = next !== sent;
        return next;
      },

      // The upstream refused the turn.
      failed(status) {
        advice?.failed(status);
        if (stale()) return;
        // Not every model or gateway takes a 1h TTL. Do not keep breaking the session with it.
        if (status === 400 && promotedHere) {
          lane.promoted = false;
          lane.hourActive = false;
          lane.promotionBlocked = true;
        }
      },

      // Call after a successful reply. `body` is what was sent, `payload` its exact text or bytes.
      done(usage, { url, headers: sendHeaders, body: sent, payload, allow, onSend, onSettled, onResponse }) {
        advice?.done(usage, sent);
        if (stale()) return;
        const config = settings();
        if (!covers(mode, config)) return;
        const found = markers(sent);
        if (!found.length) return;
        const read = usage?.cache_read_input_tokens || 0;
        const write = usage?.cache_creation_input_tokens || 0;
        lane.model = model;
        lane.hasTools = hasTools;
        lane.stoppedReason = "";

        const last = lane.last;
        const fingerprint = config.adaptiveTtl ? prefixFingerprint("claude-sub", sent) : null;
        const hourOnly = found.every((marker) => marker.ttl === "1h");
        if (fingerprint && last?.fingerprint && !lane.promoted && !lane.promotionBlocked && !hourOnly
          // Past an hour the 1h entry would have expired too, so that pause is no reason to pay for one.
          && startedAt - last.at > ttlMs && startedAt - last.at <= HOUR_MS && write > 0 && last.cached - read >= MIN_LOST_TOKENS && samePrefix(last.fingerprint, fingerprint)) {
          lane.promoted = true;
          lane.promotions += 1;
          totals.adaptiveTtlPromotions += 1;
          log("[keep-warm] cache expired while idle: using the 1h TTL from the next cold write of this session");
        }
        lane.last = { at: now(), cached: read + write, fingerprint };

        if (!(read + write)) return stop(key, lane, "not_cached");
        // A 1h entry outlives the whole ping window, so warming it would only cost money.
        if (hourOnly) return stop(key, lane, "ttl_1h");
        // A thinking budget must be below max_tokens, and changing it would miss the message cache.
        if (sent.thinking?.type === "enabled") return stop(key, lane, "thinking_budget");
        if (config.maxPings < 1) return stop(key, lane, "max_pings");
        const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : typeof payload === "string" ? payload : JSON.stringify(payload);
        const replay = pingPayload(text);
        const bytes = Buffer.byteLength(replay);
        if (bytes > MAX_SNAPSHOT_BYTES) return stop(key, lane, "too_large");
        const headersOut = { ...sendHeaders, accept: "application/json" };
        delete headersOut["content-length"];
        arm(key, lane, { url: String(url), headers: headersOut, payload: replay, allow, onSend, onSettled, onResponse }, bytes, startedAt, config);
      },
    };
  }

  function stats() {
    const current = settings();
    const sessions = [];
    for (const [key, lane] of [...lanes].reverse()) {
      if (sessions.length >= STATS_ROWS) break;
      sessions.push({
        session: lane.session,
        agentId: lane.agentId,
        mode: lane.mode === "sub" ? "subscription" : "api",
        active: armed.has(key),
        keepWarmPings: lane.pings,
        keepWarmStoppedReason: lane.stoppedReason,
        adaptiveTtlPromotions: lane.promotions,
      });
    }
    return { enabled: current.enabled === true, subscription: current.subscription === true, totals: { ...totals }, sessions, ttlAdvisor: advisor.stats() };
  }

  function shutdown() {
    closed = true;
    for (const key of [...armed.keys()]) disarm(key);
  }

  return { begin, stats, shutdown, get pending() { return armed.size; } };
}
