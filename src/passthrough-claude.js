// Claude Code subscription passthrough: the native Anthropic protocol, straight to api.anthropic.com.
// The caller's Authorization header is used for the upstream request and is never logged or written to disk. Only when
// settings.cacheKeepWarm.subscription is on is it also held in memory, for the warming pings of that session.
import path from "node:path";
import { isDirectLoopback, keysMatch } from "./net-guard.js";
import { heldChoice, laneKey, noteChoice, notePrimaryCache } from "./affinity.js";
import { optimizeNativeAnthropicTrailing } from "./optimizer.js";
import { anthropicBlockedJson, anthropicBlockedSse } from "./loop-guard.js";
import { loadState, recordLoopBlock, recordVisualLoopBlock, recordFallbackCheck, recordSafeguardRequest, recordSafeguardResponse, recordSubscriptionTurn, prefixFingerprint, recordCacheTurn, recordHintTurn, recordOutput } from "./state.js";
import { injectLedger } from "./ledger.js";
import { boosterSettings, readBlobUsable } from "./cache-boosters.js";
import { dedupToolLines, lineDedupAllowed } from "./line-dedup.js";
import { splitSystemCache } from "./system-split.js";
import { recordCacheBooster } from "./state.js";
import { redactLogText } from "./redact.js";
import { fleetIdentity, nativeAnatomy, recordFleetTurn } from "./fleet.js";
import { anthropicRequestToOpenAI } from "./adapters/anthropic-front.js";
import { fallbackPrice, priceFor, subscriptionSavings } from "./pricing.js";
import { createSplitMeter } from "./output-waste.js";
import { noteClientRequest, noteUpstreamRequest } from "./mcp-bloat.js";
import { carriesSafeguards, guardedReason, hasSafeguardResults, isFallbackCheck } from "./auto-mode.js";
import { admitAgent, laneFor, overAgentBudget, sendStop } from "./agent-guard.js";
import { autoOffloadActive, computePace } from "./pace.js";
import { recordLimits } from "./limit-log.js";
import { applyComputerUse, checkVisualLoop } from "./computer-use.js";
import { filterArrivals } from "./arrival-filters.js";
import { MIN_BODY_BYTES, NO_READ_BLOB_MAX_CHARS, clientHeaders, confirmedViewLoop, isOtherKey, loopbackOrigin, observeCompaction, observeSessionLedger, relay, spliceJson, trimmedPayload } from "./passthrough-common.js";
import { estimateTokensFromBody } from "./tokens.js";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
const ROUTES = {
  "POST /v1/messages": "messages",
  "POST /messages": "messages",
  "POST /v1/messages/count_tokens": "count_tokens",
  "GET /v1/models": "models",
};

const RESPONSE_HEADERS = new Set(["content-type", "content-encoding", "content-length", "retry-after", "retry-after-ms", "x-should-retry", "request-id"]);

export function claudeSubEnabled(config) {
  return config.settings?.subscriptionPassthrough?.claude === true;
}

function bearerToken(req) {
  const auth = String(req.headers.authorization || "");
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

// "" means this is not subscription traffic. Loopback is checked separately, so the server can answer 403.
export function claudeSubRoute(req, pathname, config) {
  if (!claudeSubEnabled(config)) return "";
  const route = ROUTES[`${req.method} ${pathname}`];
  if (!route) return "";
  const token = bearerToken(req);
  const proxyKey = config.runtime?.proxyApiKey;
  if (!token || /\s/.test(token) || isOtherKey(token, config) || keysMatch(String(req.headers["x-api-key"] || "").trim(), proxyKey)) return "";
  const beta = req.headers["anthropic-beta"];
  if (route === "messages") return beta ? route : "";
  // Codex also asks for /v1/models, so require an Anthropic header to tell the two apart.
  return beta || req.headers["anthropic-version"] ? route : "";
}

export function isClaudeSubRequest(req, pathname, config) {
  return Boolean(claudeSubRoute(req, pathname, config)) && isDirectLoopback(req, config);
}

const header = (req, name) => String(req.headers[name] || "").trim();

export function hintHeaders(req) {
  return {
    promptId: header(req, "x-claude-code-prompt-id"),
    agentType: header(req, "x-claude-code-agent-type"),
    requestClass: header(req, "x-claude-code-request-class"),
  };
}

// Subagents and side requests share their session with the main thread, so each gets its own lane.
function cacheLane(req, body) {
  const userId = String(body.metadata?.user_id || "");
  let session = header(req, "x-claude-code-session-id");
  if (!session) {
    try {
      session = String(JSON.parse(userId).session_id || "");
    } catch {
      session = /session_([0-9a-f-]{36})/.exec(userId)?.[1] || "";
    }
  }
  const { agentType, requestClass } = hintHeaders(req);
  return { session, lane: header(req, "x-claude-code-agent-id") || agentType || requestClass || "main" };
}

// The offload model for this request, or "" when it must stay on the subscription. `held` means this turn was already
// offloaded, so it stays there even if plan utilization has since dropped under the automatic threshold.
export function offloadTarget(req, config, now = Date.now(), held = false) {
  const hints = config.settings?.subscriptionPassthrough?.offloadHints;
  // Past the utilization threshold the same turns are offloaded even with offloadHints switched off.
  if (!hints || (!held && hints.enabled !== true && !autoOffloadActive(config, now))) return "";
  const requestClass = String(req.headers["x-claude-code-request-class"] || "").trim();
  if (!requestClass || requestClass === "main") return "";
  const listed = (hints.classes || []).includes(requestClass);
  const agent = requestClass === "subagent" && (hints.agentTypes || []).includes(String(req.headers["x-claude-code-agent-type"] || "").trim());
  return listed || agent ? hints.targetModel || "auto" : "";
}

const TRANSLATABLE_BLOCKS = new Set(["text", "image", "document", "tool_use", "tool_result", "thinking", "redacted_thinking"]);

function translatableContent(content) {
  return !Array.isArray(content) || content.every((block) => typeof block === "string"
    || (TRANSLATABLE_BLOCKS.has(block?.type) && (block.type !== "tool_result" || translatableContent(block.content))));
}

// Server tools, tool search, structured output and similar features only work on Anthropic. The routed pipeline would drop them
// without an error, so those turns stay on the subscription.
export function canOffload(body) {
  if (guardedReason(body)) return false;
  if (!Array.isArray(body.messages) || !body.messages.every((msg) => msg && typeof msg === "object" && !Array.isArray(msg) && translatableContent(msg.content))) return false;
  if (Array.isArray(body.tools) && body.tools.some((tool) => (tool?.type && tool.type !== "custom") || tool?.defer_loading === true)) return false;
  return !(body.output_config?.format || body.output_format || body.container || body.mcp_servers?.length);
}

// Nothing that identifies the subscription may travel to another provider.
export function offloadHeaders(headers) {
  const next = { ...headers };
  for (const name of Object.keys(next)) {
    if (/^(authorization|proxy-authorization|x-api-key|x-inference-authorization|cookie|chatgpt-account-id)$/.test(name) || name.startsWith("anthropic-")) {
      delete next[name];
    }
  }
  return next;
}

export function upstreamOrigin(config) {
  return loopbackOrigin(config.runtime?.anthropicPassthroughUrl) || ANTHROPIC_ORIGIN;
}

function upstreamHeaders(req, stream) {
  const headers = clientHeaders(req);
  headers["anthropic-version"] ||= "2023-06-01";
  headers.accept ||= stream ? "text/event-stream" : "application/json";
  return headers;
}

export function responseHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (RESPONSE_HEADERS.has(name) || name.startsWith("anthropic-")) out[name] = value;
  }
  return out;
}

// Keeps a limit for `stingyroute usage` when it moved a whole point. Only `stingyroute start` sets `limitLog`.
export function keepLimits(runtime) {
  if (!runtime.limitLog) return;
  const { windows = [] } = computePace(runtime.claudeRateLimit) || {};
  const limits = windows.map(({ span, utilization, resetAt }) => ({ kind: span === "7d" ? "seven_day" : "five_hour", percentUsed: Math.floor(utilization * 100 + 1e-6), resetsAt: resetAt }));
  const seen = JSON.stringify(limits);
  if (seen === runtime.limitsKept) return;
  runtime.limitsKept = seen;
  try {
    recordLimits(limits);
  } catch {
    // A full disk must not stop the reply.
  }
}

// The latest plan limits Anthropic reported, for the dashboard. Held in memory, so a restart never shows old numbers.
function noteRateLimit(config, headers) {
  const unified = Object.entries(headers).filter(([name]) => name.startsWith("anthropic-ratelimit-unified-"));
  if (!unified.length || !config.runtime) return;
  config.runtime.claudeRateLimit = {
    at: Date.now(),
    headers: Object.fromEntries(unified.map(([name, value]) => [name.slice("anthropic-ratelimit-unified-".length), String(value).slice(0, 200)])),
  };
  keepLimits(config.runtime);
}

function blockText(content) {
  if (typeof content === "string") return content;
  return JSON.stringify(content ?? "");
}

// The loop guard reads OpenAI-shaped history. This view is for inspection only and is never sent.
// Pressing Tab three times in one batch of toolset calls is one decision, so a repeat right after its twin is left out.
function repeatsInBatch(calls) {
  const same = (a, b) => a.toolset_name && a.toolset_name === b?.toolset_name && a.name === b.name && JSON.stringify(a.input) === JSON.stringify(b.input);
  return calls.filter((call, i) => same(call, calls[i - 1])).map((call) => call.id);
}

function loopView(messages) {
  const view = [];
  const skipped = new Set();
  for (const msg of messages) {
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    if (msg?.role === "assistant") {
      const used = blocks.filter((block) => block?.type === "tool_use");
      for (const id of repeatsInBatch(used)) skipped.add(id);
      const calls = used.filter((block) => !skipped.has(block.id)).map((block) => ({ id: block.id, name: block.name, arguments: block.input }));
      view.push({ role: "assistant", tool_calls: calls });
      continue;
    }
    const results = blocks.filter((block) => block?.type === "tool_result");
    // Claude Code adds reminder text next to tool results, which does not start a new user turn.
    if (results.length) for (const block of results.filter((item) => !skipped.has(item.tool_use_id))) view.push({ role: "tool", tool_call_id: block.tool_use_id, content: blockText(block.content) });
    else view.push({ role: msg?.role, content: "" });
  }
  return view;
}

export function confirmedLoop(messages, settings) {
  if (!Array.isArray(messages)) return { blocked: false };
  return confirmedViewLoop(loopView(messages), settings);
}

// Runs the guard and the session ledger on one converted history, which is never sent.
function inspect(req, body, config) {
  try {
    const view = anthropicRequestToOpenAI(body).messages;
    const { session, lane } = cacheLane(req, body);
    const meta = { sessionId: session, client: req.headers["user-agent"] };
    return {
      livelock: observeCompaction(view, config, meta),
      ledger: observeSessionLedger(view, config, { ...meta, lane, requestClass: hintHeaders(req).requestClass }),
    };
  } catch {
    // A body the adapter cannot read is Anthropic's to judge.
    return { livelock: { blocked: false }, ledger: null };
  }
}

function hasReadBlob(tools) {
  return Array.isArray(tools) && tools.some((tool) => /(^|__)read_blob$/.test(String(tool?.name || "")));
}

// A deferred tool can appear without breaking the cached prefix, so it must not re-trim outputs that are already cached.
function canReadBlobs(body, headers) {
  const settled = readBlobUsable(body, headers, hasReadBlob(body.tools));
  return settled || hasReadBlob(Array.isArray(body.tools) ? body.tools.filter((tool) => tool?.defer_loading !== true) : []);
}

// Requests with `safeguards` go out as received, because the server reviews what they carry. Later turns of the same
// lane do too, so its cached prefix does not switch between a trimmed and a full history.
const verbatimLanes = new Set();
const VERBATIM_MAX = 1000;

function verbatimLane(lane, body) {
  if (!carriesSafeguards(body)) return verbatimLanes.has(lane);
  verbatimLanes.delete(lane);
  verbatimLanes.add(lane);
  if (verbatimLanes.size > VERBATIM_MAX) verbatimLanes.delete(verbatimLanes.values().next().value);
  return true;
}

function trimBody(body, headers, config) {
  const settings = config.settings || {};
  const compression = settings.passthroughCompression || "light";
  if (compression === "off") return { body, tokensStripped: 0 };
  const max = settings.singleToolMaxChars ?? 12000;
  const trimSettings = !canReadBlobs(body, headers) && max > 0 ? { ...settings, singleToolMaxChars: Math.max(max, NO_READ_BLOB_MAX_CHARS) } : settings;
  try {
    return optimizeNativeAnthropicTrailing(body, trimSettings, {
      compression,
      blobSpilloverDir: config.runtime?.blobSpilloverDir || path.join(process.cwd(), "blobs"),
    });
  } catch (err) {
    // Trimming is optional. A full disk must not fail the turn.
    console.log(`[claude-sub] trim skipped: ${redactLogText(err.message)}`);
    return { body, tokensStripped: 0 };
  }
}


function record(config, model, usage, meter, tokensStripped, { req, body, at } = {}) {
  const input = usage.input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const output = usage.output_tokens || 0;
  const name = redactLogText(model || "").slice(0, 200);
  recordSubscriptionTurn(loadState(), { mode: "claude-sub", model: name, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, tokensStripped, savings: subscriptionSavings({ model: name, tokensStripped, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, providers: config.providers, fallback: fallbackPrice(config.runtime) }) });
  recordOutput(loadState(), body ? fleetIdentity(req.headers, body) : null, { model: name, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, cacheWrite1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens || 0, outputTokens: output, meter }, config);
  if (body) {
    recordHintTurn(hintHeaders(req), { tokens: input + cacheRead + cacheWrite + output }, at);
    recordFleetTurn(fleetIdentity(req.headers, body), { model: name, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, anatomy: nativeAnatomy(body) }, at);
    const { agentType, requestClass } = hintHeaders(req);
    const subagent = !["auxiliary", "compaction"].includes(requestClass) && Boolean(header(req, "x-claude-code-agent-id") || agentType || requestClass === "subagent" || requestClass === "workflow");
    notePrimaryCache(laneKey(body, req.headers), { price: priceFor(model, config.providers), cacheReadTokens: cacheRead }, at);
    recordCacheTurn({ ...cacheLane(req, body), subagent, fingerprint: prefixFingerprint("claude-sub", body), inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }, at);
  }
  console.log(`[claude-sub] ${name} | in:${input + cacheRead + cacheWrite}(cached:${cacheRead}) out:${output} | trimmed:${tokensStripped} | $0.00`);
}

function sendError(res, status, type, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const payload = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function upstreamUrl(req, config, route) {
  const search = new URL(req.url || "/", "http://127.0.0.1").search;
  const apiPath = route === "messages" ? "/v1/messages" : route === "count_tokens" ? "/v1/messages/count_tokens" : "/v1/models";
  return new URL(`${upstreamOrigin(config)}${apiPath}${search}`);
}

function forward(req, res, config, { route, payload, stream, onDone, onStatus }) {
  const inspect = route === "messages" ? hasSafeguardResults : undefined;
  const meter = createSplitMeter();
  return relay(req, res, config, {
    url: upstreamUrl(req, config, route),
    onStatus,
    headers: upstreamHeaders(req, stream),
    payload,
    stream,
    responseHeaders: (headers) => {
      noteRateLimit(config, headers);
      return responseHeaders(headers);
    },
    pickUsage: (event) => [event.message?.usage, event.usage],
    inspect,
    observe: meter.observe,
    onDone: onDone && ((usage, reviewed) => {
      if (reviewed) recordSafeguardResponse(loadState());
      onDone(usage, meter);
    }),
    onUnreachable: (err) => sendError(res, 502, "api_error", `Could not reach Anthropic: ${redactLogText(err.code || err.message)}`),
  });
}

// `offload(parsed, target, onUnavailable)` runs the routed pipeline and calls onUnavailable
// instead of writing a failure, so the turn can still go to the subscription.
export async function handleClaudeSub(req, res, config, route, { readBodyBytes, finishTooLarge, offload, keepWarm }) {
  if (route === "models") return forward(req, res, config, { route });

  let raw;
  try {
    raw = await readBodyBytes(req, Math.max(config.runtime?.maxBodyBytes || 0, MIN_BODY_BYTES));
  } catch (err) {
    if (err.status === 413) return finishTooLarge(req, res);
    return sendError(res, err.status || 400, "invalid_request_error", "Could not read the request body");
  }
  let parsed = null;
  const encoding = req.headers["content-encoding"];
  if (!encoding || encoding === "identity") {
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      // Forwarded as received so the client sees Anthropic's own error.
    }
  }
  if (route === "messages") noteClientRequest(req.headers, parsed);
  const classifier = route === "messages" && isFallbackCheck(parsed);
  const agentLane = route === "messages" ? laneFor(req.headers, parsed) : null;
  if (route === "messages") {
    if (carriesSafeguards(parsed)) recordSafeguardRequest(loadState());
    if (classifier) recordFallbackCheck(loadState());
    const stop = admitAgent(agentLane, { body: parsed, settings: config.settings, res, classifier });
    if (stop) return sendStop(res, stop, "anthropic");
    const looping = checkVisualLoop(parsed, { headers: req.headers, settings: config.settings });
    if (looping) {
      recordVisualLoopBlock(loadState());
      return sendStop(res, looping, "anthropic");
    }
  }
  // The client's own safety check goes out as it came: no guard may answer it and nothing may be added to it.
  if (classifier) {
    return forward(req, res, config, { route, payload: raw, stream: Boolean(parsed.stream), onDone: (usage, meter) => record(config, parsed.model, usage, meter, 0) });
  }

  // A compressed or unreadable body goes through untouched.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || route !== "messages") {
    const onDone = route === "messages" ? (usage, meter) => record(config, "", usage, meter, 0) : undefined;
    return forward(req, res, config, { route, payload: raw, stream: false, onDone });
  }

  // A new request cancels this thread's pending ping at once, wherever the turn ends up going.
  const warm = keepWarm?.begin({ mode: "sub", headers: req.headers, body: parsed });
  const lane = laneKey(parsed, req.headers);
  const native = () => {
    // Also covers a failed offload: the rest of the turn stays on the subscription.
    noteChoice(lane, parsed.messages, "native");
    const { livelock, ledger } = inspect(req, parsed, config);
    const loop = livelock.blocked ? livelock : confirmedLoop(parsed.messages, config.settings);
    if (loop.blocked) {
      if (!livelock.blocked) recordLoopBlock(loadState());
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(anthropicBlockedSse(parsed.model, loop.message));
        return;
      }
      const payload = JSON.stringify(anthropicBlockedJson(parsed.model, loop.message));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(payload);
      return;
    }
    // The steps below still see the request, so each remembers to leave this conversation alone.
    const verbatim = verbatimLane(lane, parsed);
    const seen = applyComputerUse(parsed, { headers: req.headers, settings: config.settings, blobDir: config.runtime?.blobSpilloverDir || path.join(process.cwd(), "blobs") });
    const arrived = filterArrivals(seen, { headers: req.headers, blobDir: config.runtime?.blobSpilloverDir, trimCompression: config.settings?.passthroughCompression || "light" });
    let trimmed = verbatim ? { body: parsed, tokensStripped: 0 } : trimBody(arrived.body, req.headers, config);
    if (!verbatim) trimmed = { ...trimmed, tokensStripped: (trimmed.tokensStripped || 0) + arrived.savedTokens };
    if (lineDedupAllowed(parsed, lane, config.settings) && !verbatim) {
      const deduped = dedupToolLines(trimmed.body);
      if (deduped !== trimmed.body) {
        const saved = estimateTokensFromBody(trimmed.body) - estimateTokensFromBody(deduped);
        trimmed = { ...trimmed, body: deduped, tokensStripped: (trimmed.tokensStripped || 0) + Math.max(0, saved) };
      }
    }
    let { payload, tokensStripped } = trimmedPayload(raw, parsed, trimmed);
    let sent = payload === raw ? parsed : trimmed.body;
    if (boosterSettings(config.settings).anthropicSystemSplitPassthrough && !guardedReason(parsed)) {
      const laid = splitSystemCache(sent, { key: lane, splitText: false });
      const text = laid === sent ? null : spliceJson(payload.toString("utf8"), sent, laid, { addKeys: true });
      if (text != null) {
        [payload, sent] = [text, laid];
        recordCacheBooster(loadState(), "anthropicSystemSplit");
      }
    }
    const noted = injectLedger(sent, ledger, { enabled: config.settings?.sessionLedgerInject === true && !verbatim });
    if (noted !== sent) {
      const text = spliceJson(payload.toString("utf8"), sent, noted);
      if (text != null) [payload, sent] = [text, noted];
    }
    const promoted = warm ? warm.promote(sent) : sent;
    if (promoted !== sent) {
      const text = spliceJson(payload.toString("utf8"), sent, promoted, { addKeys: true });
      if (text != null) [payload, sent] = [text, promoted];
    }
    noteUpstreamRequest(sent);
    // Hash what Anthropic receives, which is what its cache sees.
    const turn = { req, body: sent, at: Date.now() };
    return forward(req, res, config, {
      route,
      payload,
      stream: Boolean(parsed.stream),
      onStatus: (status) => {
        if (status !== 200) warm?.failed(status);
      },
      onDone: (usage, meter) => {
        record(config, parsed.model, usage, meter, tokensStripped, turn);
        if (!warm) return;
        try {
          warm.done(usage, {
            url: upstreamUrl(req, config, route),
            headers: upstreamHeaders(req, false),
            body: sent,
            payload,
            // Turning the passthrough off also ends its pings.
            allow: () => (claudeSubEnabled(config) ? "" : "disabled"),
            onResponse: (headers) => noteRateLimit(config, headers),
          });
        } catch (err) {
          // Warming is optional and must not break a turn that already succeeded.
          console.log(`[keep-warm] not armed: ${redactLogText(err.message)}`);
        }
      },
    });
  };

  const held = heldChoice(lane, parsed.messages, config.settings);
  if (held === "native") return native();
  const target = offloadTarget(req, config, Date.now(), held === "offload");
  // Past a spend cap the turn stays on the subscription, which costs nothing more.
  if (target && canOffload(parsed) && !overAgentBudget(agentLane, config.settings)) {
    noteChoice(lane, parsed.messages, "offload");
    return offload(parsed, target, native);
  }
  return native();
}
