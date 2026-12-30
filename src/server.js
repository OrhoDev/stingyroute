import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadState, snapshotHealth, clearCooldowns, flushStateSync, recordLoopBlock, recordVisualLoopBlock, recordSubscriptionOffload, estimateInputTokens, recordHintTurn, recordSafeguardRequest, recordFallbackCheck, startDay } from "./state.js";
import { agentPaused, budgetOverview, pausedStop, raiseAlerts } from "./agent-budgets.js";
import { admitAgent, agentGuardSnapshot, laneFor, sendStop, withAgentContext } from "./agent-guard.js";
import { carriesSafeguards, guardedMessage, guardedReason, isFallbackCheck } from "./auto-mode.js";
import { applyComputerUse, checkVisualLoop } from "./computer-use.js";
import { handleGuardedApi, usesNativeScreenTools } from "./guarded-api.js";
import { resolveApiKey, sanitizeConfig, saveLiveConfig, applyProviderApiKey, readOpenRouterModelCache } from "./config.js";
import { readOpenRouterBalance, invalidateBalanceCache } from "./balances.js";
import { imageCacheSize } from "./image-cache.js";
import { checkHistoryLoop, checkResponseLoop, openaiBlockedJson, openaiBlockedSse, anthropicBlockedJson, anthropicBlockedSse } from "./loop-guard.js";
import { finalizeStreamAccounting, resolveAgent, iterateSse, sseToOpenAIResponse } from "./router.js";
import { LiveReply, plainView } from "./native-claude.js";
import { noteGuardedLane, routeWithLanePolicies } from "./aux-offload.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse } from "./adapters/anthropic-front.js";
import { CODEX_WAIT_TOOLS, responsesRequestToChat, responsesToolMap, chatResponseToResponses, streamChatToResponsesSse, responsesFailedSse } from "./adapters/responses-front.js";
import { parseUsage, normalizeOpenAISse } from "./adapters/openai.js";
import { isOpenRouterUrl } from "./adapters/http.js";
import { handleHookEvent, hooksAsk, readHookState, readNow, subagentStops } from "./hook.js";
import { cardText } from "./now.js";
import { watchAgent, watchedAgents } from "./agent-watch.js";
import { questionFor, withHeldBlocks, withHeldCalls } from "./ask-in-chat.js";
import { copyFirst } from "./agent-copy.js";
import { hostIsLocal, remoteIsLoopback, hasForwardingHeaders, bindIsLoopback, keysMatch, isDirectLoopback } from "./net-guard.js";
import { laneKey, noteStall } from "./affinity.js";
import { confirmedLoop, claudeSubEnabled, claudeSubRoute, handleClaudeSub, offloadHeaders, hintHeaders } from "./passthrough-claude.js";
import { codexSubRoute, handleCodexSub } from "./passthrough-codex.js";
import { handleNativeResponses, planNativeResponses } from "./native-responses.js";
import { observeCompaction, observeSessionLedger, spliceJson } from "./passthrough-common.js";
import { injectLedger, ledgerSnapshot } from "./ledger.js";
import { redactLogText } from "./redact.js";
import { fleetIdentity, fleetRows, prefixTax } from "./fleet.js";
import { noteClientRequest, noteUpstreamRequest, runWithDiagnostics } from "./mcp-bloat.js";
import { savingsSummary, shadowBasis } from "./pricing.js";
import { autoOffloadActive, computePace } from "./pace.js";
import { createKeepWarm } from "./cache-keep-warm.js";
import { noteResponsesRequest } from "./ttl-advisor.js";
import { geminiClientKey, geminiRoute, handleGemini, isGeminiPath } from "./gemini-native.js";
import { runtimeLane, setRuntimeStore } from "./runtimes.js";
import { stateStore } from "./runtime-memory.js";
import { shapeStop, writeStop } from "./stop-shape.js";
import { noteWake, setWakeStore, wakeSnapshot } from "./wake.js";
import { filterArrivals } from "./arrival-filters.js";

export { parseHostHeader, hostIsLocal } from "./net-guard.js";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD = path.join(SRC_DIR, "dashboard.html");
const STATIC_ASSETS = {
  "/favicon.svg": { file: "icon.svg", type: "image/svg+xml; charset=utf-8" },
  "/icon.svg": { file: "icon.svg", type: "image/svg+xml; charset=utf-8" },
  "/favicon.ico": { file: "favicon.ico", type: "image/x-icon" },
  "/favicon.png": { file: "favicon.png", type: "image/png" },
  "/apple-touch-icon.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/apple-touch-icon-precomposed.png": { file: "apple-touch-icon.png", type: "image/png" },
  "/icon.png": { file: "icon.png", type: "image/png" },
};
const staticCache = new Map();

function sendStatic(res, asset) {
  let body = staticCache.get(asset.file);
  if (!body) {
    body = fs.readFileSync(path.join(SRC_DIR, asset.file));
    staticCache.set(asset.file, body);
  }
  res.writeHead(200, securityHeaders({
    "content-type": asset.type,
    "content-length": body.length,
    "cache-control": "public, max-age=86400",
  }));
  res.end(body);
}

function securityHeaders(extra = {}) {
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    ...extra,
  };
}

function json(res, status, body, onDone) {
  const payload = JSON.stringify(body);
  res.writeHead(status, securityHeaders({
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  }));
  res.end(payload, onDone);
}

function finishTooLarge(req, res) {
  // Send the 413 at once, but end the response only after the rest of the body has been read.
  // Ending it earlier closes the socket with unread data, and the client gets a reset instead.
  const payload = JSON.stringify({ error: { message: "payload too large" } });
  res.writeHead(413, securityHeaders({
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  }));
  res.write(payload);
  // Give up only if the client keeps sending.
  const timer = setTimeout(() => req.destroy(), 5000);
  if (typeof timer.unref === "function") timer.unref();
  const finish = () => {
    clearTimeout(timer);
    res.end();
  };
  req.on("end", finish);
  req.on("error", finish);
  if (req.readableEnded) finish();
  else req.resume();
}

function anthropicErrorType(status) {
  if (status === 400) return "invalid_request_error";
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  return "api_error";
}

function anthropicErrorSse(message, status) {
  const payload = { type: "error", error: { type: anthropicErrorType(status), message: message || "upstream failure" } };
  return `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
}

function scopedApiPath(pathname) {
  return pathname.startsWith("/v1/") || pathname === "/messages" || isGeminiPath(pathname);
}

function originAllowed(origin, config) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return true;
    return Boolean(config?.runtime?.tunnelHost) && host === config.runtime.tunnelHost;
  } catch {
    return false;
  }
}

function configWriteBlocked(req, config) {
  if (config.runtime.tunnel) return "Config editor disabled while --tunnel is active";
  if (hasForwardingHeaders(req)) return "Forwarded requests cannot edit config";
  if (!remoteIsLoopback(req) || !hostIsLocal(req.headers.host)) return "Config editor is local-only";
  return "";
}

function extractKey(req) {
  const auth = req.headers.authorization || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  if (req.headers["x-api-key"]) return String(req.headers["x-api-key"]).trim();
  return "";
}

function authRequired(config, pathname) {
  const key = config.runtime.proxyApiKey;
  if (!key) return false;
  if (scopedApiPath(pathname)) return true;
  if (config.runtime.tunnel && (
    pathname === "/"
    || pathname === "/dashboard.html"
    || Boolean(STATIC_ASSETS[pathname])
    || pathname === "/health"
    || pathname === "/api/stats"
    || pathname === "/api/balances"
    || pathname === "/api/ledger"
  )) return true;
  if (!bindIsLoopback(config.runtime.host) && (
    pathname === "/"
    || pathname === "/dashboard.html"
    || Boolean(STATIC_ASSETS[pathname])
    || pathname === "/health"
    || pathname === "/api/stats"
    || pathname === "/api/balances"
    || pathname.startsWith("/api/")
    || pathname === "/dashboard/cooldowns/reset"
  )) return true;
  return false;
}

function rawRequestPath(reqUrl) {
  const raw = String(reqUrl || "/");
  const cut = raw.search(/[?#]/);
  let pathPart = cut === -1 ? raw : raw.slice(0, cut);
  if (/^https?:\/\//i.test(pathPart)) {
    const slash = pathPart.indexOf("/", pathPart.indexOf("://") + 3);
    pathPart = slash === -1 ? "/" : pathPart.slice(slash);
  }
  return pathPart || "/";
}

function rawPathIsProfileScoped(rawPath) {
  return rawPath === "/p" || rawPath.startsWith("/p/");
}

function normalizedProfilePathAllowed(pathname) {
  const match = /^\/p\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return false;
  return scopedApiPath(match[2] || "/");
}

async function readBody(req, limit) {
  return (await readBodyBytes(req, limit)).toString("utf8");
}

// Claude Code adds up to about 1 MB of `safeguards` to a request.
const SAFEGUARDS_ALLOWANCE_BYTES = 2 * 1024 * 1024;

// Relays a failure the router built. A passed-through upstream limit keeps its own body and headers.
// A spent budget or free-only refusal is worded for the runtime that asked, so it stops retrying.
function sendFailure(res, result, dialect) {
  const shaped = result.noRetry && result.status === 429 && result.raw == null
    && shapeStop(res.req.headers, { kind: "daily_budget", message: result.json?.error?.message || "Daily paid budget exceeded." }, dialect);
  if (shaped) {
    writeStop(res, shaped);
    return true;
  }
  if (result.noRetry) res.setHeader("x-should-retry", "false");
  if (result.raw == null) return false;
  res.writeHead(result.status, securityHeaders({ "content-type": "application/json; charset=utf-8", ...result.headers }));
  res.end(result.raw);
  return true;
}

function readBodyBytes(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!tooLarge) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!tooLarge) reject(err);
    });
  });
}

function logLine(entry) {
  const usage = entry.usage || {};
  const raw = entry.optimized?.rawTokens || 0;
  const forwarded = entry.optimized?.forwardedTokens || 0;
  const saved = raw ? Math.max(0, Math.round((1 - forwarded / raw) * 100)) : 0;
  const cached = usage.cached || 0;
  const route = Array.isArray(entry.route) && entry.route.length > 1 ? entry.route.join(" -> ") : entry.provider.id;
  console.log(redactLogText(
    `[${entry.agent}/${entry.profileName}] ${route}/${entry.provider.model} | in:${usage.prompt || forwarded}(cached:${cached}) out:${usage.completion || 0} | saved:${saved}% | ${formatUsd(entry.costUsd)} (shadow:${formatUsd(entry.shadowUsd)})`,
  ));
}

function formatUsd(value) {
  const amount = Number(value || 0);
  if (!amount) return "$0.00";
  if (Math.abs(amount) < 0.0001) return `$${amount.toFixed(6)}`;
  return `$${amount.toFixed(4)}`;
}

function accountBufferedStream(config, result) {
  const sseText = result.dialect === "openai" ? normalizeOpenAISse(result.sseText) : result.sseText;
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const usage = parseUsage(assembled.usage || {});
  if (assembled.id) usage.id = assembled.id;
  finalizeStreamAccounting({ config, result, usage, log: null });
}

async function collectUpstreamText(stream) {
  const chunks = [];
  try {
    for await (const piece of stream) chunks.push(piece);
    return Buffer.concat(chunks).toString("utf8");
  } catch (err) {
    err.partialText = Buffer.concat(chunks).toString("utf8");
    throw err;
  }
}

function healthPayload(config, keepWarm) {
  const snap = snapshotHealth(loadState(), config);
  for (const provider of config.providers) {
    const quota = snap.quotas[provider.id];
    if (!quota) continue;
    quota.enabled = provider.enabled !== false;
    quota.isFree = Boolean(provider.isFree);
    quota.model = provider.model;
    quota.hasKey = Boolean(resolveApiKey(provider));
    quota.rpmLimit = provider.rpmLimit ?? null;
    quota.tpmLimit = provider.tpmLimit ?? null;
    quota.rpdLimit = provider.rpdLimit ?? null;
    quota.tpdLimit = provider.tpdLimit ?? null;
    quota.supportsTools = Boolean(provider.supportsTools);
    quota.supportsVision = Boolean(provider.supportsVision);
    quota.mayLogOrTrain = Boolean(provider.mayLogOrTrain);
  }
  const hookFile = readHookState();
  snap.totals.hookCallsCount = (snap.totals.hookCallsCount || 0) + hookFile.hookCallsCount;
  snap.totals.hookTokensSaved = (snap.totals.hookTokensSaved || 0) + hookFile.hookTokensSaved;
  snap.budgetUsd = config.runtime.dailyBudgetDefault;
  // One flat rate only exists when the user set it. Otherwise each model has its own price.
  snap.shadowBillBasis = shadowBasis(config.runtime);
  snap.shadowBillInputPer1M = snap.shadowBillBasis.inputPer1M;
  snap.shadowBillOutputPer1M = snap.shadowBillBasis.outputPer1M;
  snap.tunnel = Boolean(config.runtime.tunnel);
  snap.budgetCaps = budgetCaps(loadState(), config);
  // One named agent at its own limit leaves the others on paid models.
  snap.freeOnly = snap.budgetCaps.some((cap) => !cap.own);
  snap.agentBudgets = budgetOverview(loadState(), config);
  snap.nearCliff = Boolean(snap.recent?.[0]?.nearCliff);
  snap.maxRequestCostUsd = config.settings?.maxRequestCostUsd ?? null;
  snap.globalFreeTierMode = config.settings?.globalFreeTierMode || "profile";
  const sub = config.settings?.subscriptionPassthrough;
  snap.subscription = {
    claude: sub?.claude === true,
    codex: sub?.codex === true,
    offload: sub?.offloadHints?.enabled === true,
  };
  snap.autoOffload = { at: sub?.autoOffloadAtUtilization ?? null, active: autoOffloadActive(config) };
  snap.pace = computePace(config.runtime.claudeRateLimit);
  snap.savings = savingsSummary(snap.totals, config.runtime);
  snap.todaySavings = savingsSummary(snap.todayTotals, config.runtime);
  snap.claudeRateLimit = config.runtime.claudeRateLimit || null;
  snap.agentGuard = agentGuardSnapshot();
  snap.subagentLimits = { limits: config.settings?.subagentLimits || null, stops: subagentStops() };
  snap.scheduledWakes = wakeSnapshot();
  snap.keepWarm = keepWarm.stats();
  const warmth = new Map(snap.keepWarm.sessions.map((row) => [`${row.session}|${row.agentId}`, row]));
  snap.fleet = fleetRows().map((row) => {
    const warm = warmth.get(`${row.session}|${row.agentId}`);
    if (!warm) return row;
    const { keepWarmPings, keepWarmStoppedReason, adaptiveTtlPromotions } = warm;
    return { ...row, keepWarmPings, keepWarmStoppedReason, adaptiveTtlPromotions };
  });
  snap.prefixTax = prefixTax(config);
  snap.ttlIdleBusts = snap.cacheBusts.filter((bust) => bust.subagent && bust.reason === "ttl_expired").length;
  snap.imageCacheSize = imageCacheSize();
  snap.totals.imageCacheSize = snap.imageCacheSize;
  return snap;
}

function budgetCaps(state, config) {
  const day = snapshotHealth(state, config).today || { byAgent: {}, byProfile: {} };
  const { agents, profiles, total } = budgetOverview(state, config);
  const caps = agents.filter((row) => row.status === "stopped").map((row) => ({ scope: "agent", own: true, id: row.agent, spendUsd: row.spentUsd, budgetUsd: row.budgetUsd }));
  if (total.status === "stopped") caps.push({ scope: "total", id: "all agents", spendUsd: total.spentUsd, budgetUsd: total.budgetUsd });
  const shared = new Map(profiles.map((row) => [row.profile, row.spentUsd]));
  const named = new Set(agents.filter((row) => row.budgetUsd != null).map((row) => row.agent));
  for (const [name, profile] of Object.entries(config.profiles || {})) {
    const budget = profile.dailyBudgetUsd ?? config.runtime.dailyBudgetDefault;
    const profileSpend = shared.get(name) || 0;
    // A dedicated $0 free-only profile is a routing lock, not a spent daily cap.
    const intentionalFreeLock = profile.routingMode === "free-only" && Number(budget) === 0;
    if (!intentionalFreeLock && profileSpend >= budget) caps.push({ scope: "profile", id: name, spendUsd: profileSpend, budgetUsd: budget });
    for (const [agent, spend] of Object.entries(day.byAgent || {})) {
      if (!named.has(agent) && !intentionalFreeLock && spend >= budget) caps.push({ scope: "agent", id: agent, profile: name, spendUsd: spend, budgetUsd: budget });
    }
  }
  return caps;
}

// A POST from a web page other than our own dashboard, including one on another localhost port. Clients that are not
// browsers send neither header. Browsers too old for Sec-Fetch-Site still send Origin.
function crossSiteWrite(req) {
  const site = req.headers["sec-fetch-site"];
  if (site) return site !== "same-origin" && site !== "none";
  if (!req.headers.origin) return false;
  try {
    return new URL(req.headers.origin).host !== String(req.headers.host || "").toLowerCase();
  } catch {
    return true;
  }
}

// /a/<agent>/... names the agent, for clients that can set a base URL but no headers. The rest is handled as usual.
function takeAgentPath(req) {
  if (!/^\/a(\/|$)/.test(req.url || "")) return true;
  const match = /^\/a\/([A-Za-z0-9][A-Za-z0-9._-]{0,47})(\/(?:v1|v1beta|p|messages)(?:[/?].*)?)$/.exec(req.url);
  if (!match) return false;
  req.headers["x-stingy-agent"] = match[1];
  req.url = match[2];
  return true;
}

function modelsPayload(config) {
  const data = [];
  const seen = new Set();
  const add = (id, ownedBy) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    data.push({ id, object: "model", owned_by: ownedBy });
  };
  const profiles = config.profiles || {};
  if (Object.hasOwn(profiles, "auto")) add("auto", "stingyroute-profile");
  if (Object.hasOwn(profiles, "free") || Object.hasOwn(profiles, "auto")) add("free", "stingyroute-profile");
  for (const provider of config.providers || []) {
    if (provider.enabled === false) continue;
    add(provider.model, provider.id);
  }
  for (const id of readOpenRouterModelCache(config)) add(id, "openrouter");
  for (const id of Object.keys(profiles)) add(id, "stingyroute-profile");
  for (const provider of config.providers || []) {
    if (provider.enabled === false) continue;
    add(`${provider.id}/${provider.model}`, provider.id);
  }
  return { object: "list", data };
}

function sessionIdOf(headers, body) {
  const lane = runtimeLane(headers);
  if (lane) return lane.session;
  const id = headers["x-stingyroute-session"] || headers["x-claude-code-session-id"] || headers["x-session-id"] || headers.session_id || headers["session-id"]
    || body.metadata?.user_id || body.prompt_cache_key;
  return typeof id === "string" ? id : "";
}

const withHeld = (body) => {
  const messages = withHeldCalls(body.messages);
  return messages === body.messages ? body : { ...body, messages };
};

// The question for the user that goes out in place of a risky reply, or "". A failure here must not let the call through.
function askInChat(config, identity, messages, reply, cwd = "") {
  if (config.settings?.askInChat !== true) return "";
  const session = identity?.session || "";
  const question = questionFor({ session: `${session}|${identity?.agentId || ""}`, messages, reply, cwd });
  return question && !hooksAsk(session, config.settings) ? question : "";
}

// Copies the project before the first change of a request, so that it can be undone. An agent on another computer names
// folders that mean nothing here.
async function copyBeforeChange(req, config, entry, reply) {
  if (config.settings?.askInChat !== true || !entry || !isDirectLoopback(req, config) || hooksAsk(entry.session, config.settings)) return;
  await copyFirst(entry, reply);
}

function sendBlocked(res, model, message, { anthropic, stream }) {
  if (stream) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(anthropic ? anthropicBlockedSse(model, message) : openaiBlockedSse(model, message));
    return;
  }
  return json(res, 200, anthropic ? anthropicBlockedJson(model, message) : openaiBlockedJson(model, message));
}

function scopedPath(pathname, config) {
  const match = /^\/p\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return { pathname, profile: "" };
  const profile = match[1];
  if (!/^[a-zA-Z0-9._-]{1,48}$/.test(profile) || !Object.hasOwn(config.profiles || {}, profile)) {
    return { error: true };
  }
  const rest = match[2] || "/";
  if (!scopedApiPath(rest)) return { error: true };
  return { pathname: rest, profile };
}

function ledgerMeta(req, body) {
  const header = (name) => String(req.headers[name] || "").trim();
  const runtime = runtimeLane(req.headers);
  return {
    sessionId: sessionIdOf(req.headers, body),
    client: req.headers["user-agent"],
    lane: (runtime && runtime.agent) || header("x-claude-code-agent-id") || header("x-claude-code-agent-type") || header("x-claude-code-request-class") || "main",
    requestClass: header("x-claude-code-request-class"),
  };
}

// `parsed`, `headers` and `onUnavailable` are used for offloaded subscription turns: the body is already
// read, the headers carry no subscription credential, and a failure goes to onUnavailable unwritten.
async function handleChat(req, res, config, { anthropic, parsed: preParsed, headers = req.headers, responseModel, onUnavailable, keepWarm }) {
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  req.on("aborted", onClose);
  res.on("close", onClose);
  let parsed = preParsed;
  let bytes;
  if (!parsed) {
    try {
      bytes = await readBodyBytes(req, config.runtime.maxBodyBytes + (anthropic ? SAFEGUARDS_ALLOWANCE_BYTES : 0));
    } catch (err) {
      if (err.status === 413) {
        finishTooLarge(req, res);
        return;
      }
      json(res, err.status || 400, { error: { message: err.message } });
      return;
    }
    try {
      parsed = JSON.parse(bytes.toString("utf8") || "{}");
    } catch {
      return json(res, 400, { error: { message: "Malformed JSON body" } });
    }
    // Only a request carrying safeguards may use the extra room.
    if (bytes.length > config.runtime.maxBodyBytes && !carriesSafeguards(parsed)) {
      return json(res, 413, { error: { message: "payload too large" } });
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json(res, 400, { error: { message: "Request body must be a JSON object" } });
  }
  noteClientRequest(headers, parsed);
  // An offloaded turn was already counted and admitted on the subscription path.
  if (!onUnavailable) {
    const guarded = guardedReason(parsed);
    if (carriesSafeguards(parsed)) recordSafeguardRequest(loadState());
    if (isFallbackCheck(parsed)) recordFallbackCheck(loadState());
    const stop = admitAgent(laneFor(headers, parsed), { body: parsed, settings: config.settings, res, paid: true, classifier: isFallbackCheck(parsed) });
    if (stop) return sendStop(res, stop, anthropic ? "anthropic" : "openai");
    const looping = checkVisualLoop(parsed, { headers, settings: config.settings });
    if (looping) {
      recordVisualLoopBlock(loadState());
      return sendStop(res, looping, anthropic ? "anthropic" : "openai");
    }
    if (guarded) noteGuardedLane(config, parsed, headers);
    // Changes nothing here, but keeps the rest of this conversation from being rewritten.
    if (guarded) applyComputerUse(parsed, { headers, settings: config.settings, blobDir: config.runtime.blobSpilloverDir });
    if (guarded && anthropic) return handleGuardedApi(req, res, config, { raw: bytes, parsed, reason: guarded, keepWarm });
    if (guarded) return json(res, 400, { error: { type: "invalid_request_error", message: guardedMessage(guarded) } });
    noteWake(headers, parsed, config.settings);
  }
  if (!Array.isArray(parsed.messages) || parsed.messages.some((msg) => !msg || typeof msg !== "object" || Array.isArray(msg))) {
    return json(res, 400, { error: { message: "messages must be an array of objects" } });
  }

  if (anthropic && usesNativeScreenTools(parsed)) {
    // An offloaded subscription turn belongs back on the subscription, which forwards these as they are.
    if (onUnavailable) return onUnavailable();
    return handleNativeTools(req, res, config, { bytes, parsed, keepWarm });
  }

  // The loop guard compares tool results as the client sent them, before any screenshot is replaced by a stub.
  const asSent = parsed;
  parsed = applyComputerUse(parsed, { headers, settings: config.settings, blobDir: config.runtime.blobSpilloverDir });
  if (!onUnavailable) parsed = filterArrivals(parsed, { headers, blobDir: config.runtime.blobSpilloverDir }).body;
  if (anthropic) headers["x-stingy-anthropic-error"] = "1";
  let openaiBody;
  let unsupported = null;
  try {
    openaiBody = anthropic ? anthropicRequestToOpenAI(parsed) : parsed;
  } catch (err) {
    if (onUnavailable) return onUnavailable();
    // Claude itself may still take it, so the router decides.
    unsupported = err;
    openaiBody = anthropicRequestToOpenAI(plainView(parsed));
  }
  const stream = Boolean(parsed.stream);
  const livelock = observeCompaction(openaiBody.messages, config, {
    sessionId: sessionIdOf(req.headers, parsed),
    client: req.headers["user-agent"],
  });
  // Unlike the history check below, this verdict already compared tool results, so an offloaded turn
  // is answered here too.
  if (livelock.blocked) return sendBlocked(res, responseModel || openaiBody.model, livelock.message, { anthropic, stream });
  let loopMessages = openaiBody.messages;
  if (parsed !== asSent) {
    try {
      loopMessages = anthropic ? anthropicRequestToOpenAI(asSent).messages : asSent.messages;
    } catch {
      // The rewritten history is still a fair view.
    }
  }
  const history = checkHistoryLoop(loopMessages, config.settings);
  // Apart from screen tools, this check ignores tool results. The subscription path also compares those before it
  // blocks a turn.
  if (history.blocked && onUnavailable) return onUnavailable();
  if (history.blocked) {
    noteStall(laneKey(parsed, headers));
    recordLoopBlock(loadState());
    return sendBlocked(res, openaiBody.model, history.message, { anthropic, stream });
  }

  // An offloaded side request belongs to a session that is watched elsewhere.
  const identity = onUnavailable ? null : fleetIdentity(headers, openaiBody);
  const watch = (reply, asks) => watchAgent(identity, { headers, messages: loopMessages, tools: openaiBody.tools, reply, asks });
  const started = watch();
  const replyModel = responseModel || parsed.model;
  // An offloaded side request is not this session's own conversation.
  if (!onUnavailable) {
    const ledger = observeSessionLedger(openaiBody.messages, config, ledgerMeta(req, parsed));
    openaiBody = injectLedger(openaiBody, ledger, { enabled: config.settings?.sessionLedgerInject === true });
  }
  let result;
  const live = anthropic && stream && !onUnavailable ? new LiveReply(res) : null;
  // The subscription turn can run for minutes, so do not hold the paid budget for it.
  const fallBack = () => {
    result?.releaseBudget?.();
    return onUnavailable();
  };
  try {
  try {
    const inbound = anthropic && !onUnavailable ? "anthropic" : "";
    const args = { config, body: withHeld(openaiBody), headers, log: stream ? null : logLine, signal: abort.signal, clientBody: anthropic ? withHeldBlocks(parsed) : parsed, inbound, keepWarm, unsupported, live };
    // An offloaded subscription turn (onUnavailable) is not API-key traffic, and already has its own target.
    result = await routeWithLanePolicies(args, onUnavailable ? {} : req.headers);
  } catch (err) {
    if (onUnavailable && !abort.signal.aborted) return fallBack();
    throw err;
  }
  // routeChat records spend for any upstream attempt, including client aborts.
  // A fully buffered stream is only accounted below, so account it here if the client already left.
  if (abort.signal.aborted) {
    if (result.stream && result.sseText != null) accountBufferedStream(config, result);
    if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
    else res.end();
    return;
  }
  if (!result.stream) {
    if (result.status !== 200) {
      if (live?.started) return live.fail(redactLogText(result.json?.error?.message || "The reply broke off."));
      if (onUnavailable) return fallBack();
      if (result.unsupported) return json(res, result.status, { type: "error", error: { type: anthropicErrorType(result.status), message: result.json.error.message } });
      if (result.status === 429) {
        const agent = result.agent || "default";
        const profileName = result.profileName || "auto";
        console.log(`[${agent}/${profileName}] CAPPED`);
      }
      if (sendFailure(res, result, anthropic ? "anthropic" : "openai")) return;
      if (stream && anthropic) {
        const status = result.status >= 400 ? result.status : 502;
        res.writeHead(status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(anthropicErrorSse(result.json?.error?.message || "upstream failure", status));
        return;
      }
      return json(res, result.status, result.json);
    }
    const loop = checkResponseLoop(loopMessages, result.json, config.settings);
    if (loop.blocked && onUnavailable) return fallBack();
    const question = loop.blocked || onUnavailable ? "" : askInChat(config, identity, loopMessages, result.json, started?.root);
    watch(loop.blocked ? {} : result.json, Boolean(question));
    if (question) return sendBlocked(res, replyModel, question, { anthropic, stream });
    if (!loop.blocked) await copyBeforeChange(req, config, started, result.json);
    if (loop.blocked) {
      noteStall(laneKey(parsed, headers));
      recordLoopBlock(loadState());
      if (anthropic && stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(anthropicBlockedSse(openaiBody.model, loop.message));
        return;
      }
      if (anthropic) return json(res, 200, anthropicBlockedJson(openaiBody.model, loop.message));
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(openaiBlockedSse(openaiBody.model, loop.message));
        return;
      }
      return json(res, 200, openaiBlockedJson(openaiBody.model, loop.message));
    }
    if (result.json && typeof result.json === "object") {
      result.json.stingyroute = {
        provider: result.provider?.id || "",
        model: result.provider?.model || result.json.model || "",
        costUsd: Number(result.costUsd || 0),
        costSource: result.costSource || "estimated",
      };
    }
    if (anthropic) return json(res, 200, result.nativeJson || openaiResponseToAnthropic(result.json, replyModel));
    return json(res, 200, result.json);
  }

  let sseText = result.sseText;
  if (sseText == null) {
    try {
      sseText = await collectUpstreamText(result.upstream);
    } catch (err) {
      if (abort.signal.aborted) {
        if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
        else res.end();
        return;
      }
      if (onUnavailable) return fallBack();
      if (anthropic) {
        res.writeHead(502, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(anthropicErrorSse(err.message || "upstream stream failed", 502));
        return;
      }
      return json(res, 502, { error: { message: err.message || "upstream stream failed", type: "upstream_error" } });
    }
  }
  if (result.dialect === "openai") sseText = normalizeOpenAISse(sseText);
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const usage = parseUsage(assembled.usage || {});
  if (assembled.id) usage.id = assembled.id;
  finalizeStreamAccounting({ config, result, usage, log: logLine });
  const loop = checkResponseLoop(loopMessages, assembled, config.settings);
  if (loop.blocked && onUnavailable) return fallBack();
  const question = loop.blocked || onUnavailable ? "" : askInChat(config, identity, loopMessages, assembled, started?.root);
  watch(loop.blocked ? {} : assembled, Boolean(question));
  if (question) return live?.started ? live.block(question) : sendBlocked(res, replyModel, question, { anthropic, stream });
  if (!loop.blocked) await copyBeforeChange(req, config, started, assembled);
  if (loop.blocked) {
    noteStall(laneKey(parsed, headers));
    recordLoopBlock(loadState());
    if (live?.started) return live.block(loop.message);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(anthropic ? anthropicBlockedSse(openaiBody.model, loop.message) : openaiBlockedSse(openaiBody.model, loop.message));
    return;
  }

  if (live?.started) return live.finish();
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  if (result.dialect === "openai" && !anthropic) {
    res.end(sseText.endsWith("\n") ? sseText : `${sseText}\n`);
    return;
  }

  if (anthropic && result.native) {
    res.end(sseText.endsWith("\n\n") ? sseText : `${sseText}\n\n`);
    return;
  }

  if (anthropic) {
    res.end(openaiJsonToAnthropicSse(openaiResponseToAnthropic(assembled, replyModel)));
    return;
  }

  const events = iterateSse(sseText);
  const sseState = {};

  for (const event of events) {
    const converted = result.convertChunk(event, sseState);
    if (!converted) continue;
    if (converted.done) {
      res.write("data: [DONE]\n\n");
      continue;
    }
    res.write(`data: ${JSON.stringify(converted.chunk)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
  } finally {
    // Covers aborts and early returns; releaseBudget is idempotent.
    result?.releaseBudget?.();
  }
}

// Computer and browser toolset requests go to Anthropic with the configured key, after the same stops and opt-in
// screenshot handling as the subscription route. Nothing is translated.
async function handleNativeTools(req, res, config, { bytes, parsed, keepWarm }) {
  const loop = confirmedLoop(parsed.messages, config.settings);
  if (loop.blocked) {
    noteStall(laneKey(parsed, req.headers));
    recordLoopBlock(loadState());
    return sendBlocked(res, parsed.model, loop.message, { anthropic: true, stream: Boolean(parsed.stream) });
  }
  const seen = applyComputerUse(parsed, { headers: req.headers, settings: config.settings, blobDir: config.runtime.blobSpilloverDir });
  const sent = filterArrivals(seen, { headers: req.headers, blobDir: config.runtime.blobSpilloverDir }).body;
  noteUpstreamRequest(sent);
  // Only the rewritten results change. Serializing the whole body again would round large integers in earlier turns.
  const raw = sent === parsed ? bytes : Buffer.from(spliceJson(bytes.toString("utf8"), parsed, sent) ?? JSON.stringify(sent));
  return handleGuardedApi(req, res, config, { raw, parsed, reason: "native_tools", keepWarm });
}

async function handleResponses(req, res, config) {
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  req.on("aborted", onClose);
  res.on("close", onClose);
  let raw;
  try {
    raw = await readBodyBytes(req, config.runtime.maxBodyBytes);
  } catch (err) {
    if (err.status === 413) {
      finishTooLarge(req, res);
      return;
    }
    json(res, err.status || 400, { error: { message: err.message } });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8") || "{}");
  } catch {
    return json(res, 400, { error: { message: "Malformed JSON body" } });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return json(res, 400, { error: { message: "Request body must be a JSON object" } });
  }

  noteClientRequest(req.headers, parsed);
  const guarded = guardedReason(parsed);
  if (guarded) noteGuardedLane(config, parsed, req.headers);
  if (guarded) return json(res, 400, { error: { type: "invalid_request_error", message: guardedMessage(guarded) } });
  const stop = admitAgent(laneFor(req.headers, parsed), { body: parsed, settings: config.settings, res, paid: true });
  if (stop) return sendStop(res, stop, "openai");
  noteWake(req.headers, parsed, config.settings);
  noteResponsesRequest(parsed, req.headers);
  const looping = checkVisualLoop(parsed, { headers: req.headers, settings: config.settings });
  if (looping) {
    recordVisualLoopBlock(loadState());
    return sendStop(res, looping, "openai");
  }
  // Stateful and computer use requests go to OpenAI's own Responses API, untranslated.
  const native = planNativeResponses(config, parsed, req.headers);
  if (native) return handleNativeResponses(req, res, config, { plan: native, raw, parsed });
  const asSent = parsed;
  parsed = applyComputerUse(parsed, { headers: req.headers, settings: config.settings, blobDir: config.runtime.blobSpilloverDir });
  parsed = filterArrivals(parsed, { headers: req.headers, blobDir: config.runtime.blobSpilloverDir }).body;

  let openaiBody;
  try {
    openaiBody = responsesRequestToChat(parsed);
  } catch (err) {
    return json(res, err.status || 400, { error: { message: err.message } });
  }
  if (!Array.isArray(openaiBody.messages) || openaiBody.messages.some((msg) => !msg || typeof msg !== "object" || Array.isArray(msg))) {
    return json(res, 400, { error: { message: "input must produce an array of message objects" } });
  }

  const stream = Boolean(parsed.stream);
  const livelock = observeCompaction(openaiBody.messages, config, {
    sessionId: sessionIdOf(req.headers, parsed),
    client: req.headers["user-agent"],
  });
  // As in handleChat, repeats are judged on the results the client sent.
  const loopMessages = parsed === asSent ? openaiBody.messages : responsesRequestToChat(asSent).messages;
  const loopSettings = { ...config.settings, loopAllowlist: [...(config.settings?.loopAllowlist || []), ...CODEX_WAIT_TOOLS] };
  const history = livelock.blocked ? livelock : checkHistoryLoop(loopMessages, loopSettings);
  if (history.blocked) {
    if (!livelock.blocked) {
      noteStall(laneKey(parsed, req.headers));
      recordLoopBlock(loadState());
    }
    const blocked = openaiBlockedJson(openaiBody.model, history.message);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(streamChatToResponsesSse(blocked, parsed.model || openaiBody.model));
      return;
    }
    return json(res, 200, chatResponseToResponses(blocked, parsed.model || openaiBody.model));
  }

  const identity = fleetIdentity(req.headers, { messages: openaiBody.messages, prompt_cache_key: parsed.prompt_cache_key });
  const watch = (reply, asks) => watchAgent(identity, { headers: req.headers, messages: loopMessages, tools: openaiBody.tools, reply, asks });
  const sendQuestion = (question) => {
    const blocked = openaiBlockedJson(openaiBody.model, question);
    if (!stream) return json(res, 200, chatResponseToResponses(blocked, parsed.model || openaiBody.model));
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(streamChatToResponsesSse(blocked, parsed.model || openaiBody.model));
  };
  const started = watch();
  const ledger = observeSessionLedger(openaiBody.messages, config, ledgerMeta(req, parsed));
  openaiBody = injectLedger(openaiBody, ledger, { enabled: config.settings?.sessionLedgerInject === true });
  let result;
  try {
  // The chat body has no prompt_cache_key, so hand it on for the session view.
  const headers = typeof parsed.prompt_cache_key === "string" ? { ...req.headers, "x-stingy-conversation": parsed.prompt_cache_key } : req.headers;
  result = await routeWithLanePolicies({ config, body: withHeld(openaiBody), headers, log: stream ? null : logLine, signal: abort.signal, clientBody: parsed, inbound: "responses" }, req.headers);
  // routeChat records spend for any upstream attempt, including client aborts.
  // A fully buffered stream is only accounted below, so account it here if the client already left.
  if (abort.signal.aborted) {
    if (result.stream && result.sseText != null) accountBufferedStream(config, result);
    if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
    else res.end();
    return;
  }
  if (!result.stream) {
    if (result.status !== 200) {
      if (result.status === 429) {
        const agent = result.agent || "default";
        const profileName = result.profileName || "auto";
        console.log(`[${agent}/${profileName}] CAPPED`);
      }
      if (sendFailure(res, result, "openai")) return;
      if (stream) {
        res.writeHead(result.status >= 400 ? result.status : 502, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.end(responsesFailedSse(parsed.model || openaiBody.model, result.json?.error?.message || "upstream failure"));
        return;
      }
      return json(res, result.status, result.json);
    }
    const loop = checkResponseLoop(loopMessages, result.json, loopSettings);
    const question = loop.blocked ? "" : askInChat(config, identity, loopMessages, result.json, started?.root);
    watch(loop.blocked ? {} : result.json, Boolean(question));
    if (question) return sendQuestion(question);
    if (!loop.blocked) await copyBeforeChange(req, config, started, result.json);
    if (loop.blocked) {
      noteStall(laneKey(parsed, req.headers));
      recordLoopBlock(loadState());
      const blocked = openaiBlockedJson(openaiBody.model, loop.message);
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(streamChatToResponsesSse(blocked, parsed.model || openaiBody.model));
        return;
      }
      return json(res, 200, chatResponseToResponses(blocked, parsed.model || openaiBody.model));
    }
    return json(res, 200, chatResponseToResponses(result.json, parsed.model || openaiBody.model, responsesToolMap(asSent)));
  }

  let sseText = result.sseText;
  if (sseText == null) {
    try {
      sseText = await collectUpstreamText(result.upstream);
    } catch (err) {
      if (abort.signal.aborted) {
        if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
        else res.end();
        return;
      }
      res.writeHead(502, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(responsesFailedSse(parsed.model || openaiBody.model, err.message || "upstream stream failed"));
      return;
    }
  }
  if (result.dialect === "openai") sseText = normalizeOpenAISse(sseText);
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const usage = parseUsage(assembled.usage || {});
  if (assembled.id) usage.id = assembled.id;
  finalizeStreamAccounting({ config, result, usage, log: logLine });
  const loop = checkResponseLoop(loopMessages, assembled, loopSettings);
  const question = loop.blocked ? "" : askInChat(config, identity, loopMessages, assembled, started?.root);
  watch(loop.blocked ? {} : assembled, Boolean(question));
  if (question) return sendQuestion(question);
  if (!loop.blocked) await copyBeforeChange(req, config, started, assembled);
  if (loop.blocked) {
    noteStall(laneKey(parsed, req.headers));
    recordLoopBlock(loadState());
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(streamChatToResponsesSse(openaiBlockedJson(openaiBody.model, loop.message), parsed.model || openaiBody.model));
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.end(streamChatToResponsesSse(assembled, parsed.model || openaiBody.model, responsesToolMap(asSent)));
  } finally {
    // Covers aborts and early returns; releaseBudget is idempotent.
    result?.releaseBudget?.();
  }
}

// Runs one Claude Code side request on StingyRoute's own providers instead of the subscription.
async function offloadClaudeTurn(req, res, config, parsed, target, onUnavailable) {
  const headers = offloadHeaders(req.headers);
  headers["x-stingy-baseline-model"] = String(parsed.model || "unknown");
  if (Object.hasOwn(config.profiles || {}, target)) headers["x-stingy-profile"] = target;
  else delete headers["x-stingy-profile"];
  let fellBack = false;
  await handleChat(req, res, config, {
    anthropic: true,
    parsed: { ...parsed, model: target },
    headers,
    responseModel: parsed.model,
    onUnavailable: () => {
      fellBack = true;
      console.log("[claude-sub] offload unavailable, using the subscription");
      return onUnavailable();
    },
  });
  if (!fellBack && res.statusCode === 200) {
    const tokens = estimateInputTokens(parsed);
    recordSubscriptionOffload(loadState(), tokens);
    recordHintTurn(hintHeaders(req), { tokens, offloaded: true });
  }
}

export function createProxyServer(config) {
  setRuntimeStore(stateStore("sessions"));
  setWakeStore(stateStore("wakes"));
  // `runtime.keepWarmClock` is a test seam, set in code only.
  const keepWarm = createKeepWarm({
    ...config.runtime?.keepWarmClock,
    getSettings: () => config.settings?.cacheKeepWarm,
    log: (line) => console.log(line),
  });
  const server = http.createServer(async (req, res) => {
    server.activeRequests = (server.activeRequests || 0) + 1;
    try {
      await withAgentContext(() => runWithDiagnostics(res, () => handleProxyRequest(req, res, config, keepWarm)));
    } finally {
      server.activeRequests -= 1;
    }
  });
  server.activeRequests = 0;
  server.keepWarm = keepWarm;
  // Stop at once, not on "close", which waits for open connections.
  const close = server.close.bind(server);
  server.close = (callback) => {
    keepWarm.shutdown();
    return close(callback);
  };
  return server;
}

async function handleProxyRequest(req, res, config, keepWarm) {
    try {
      if (!originAllowed(req.headers.origin, config)) {
        return json(res, 403, { error: { message: "Forbidden origin" } });
      }
      // Model requests spend money, so this covers every POST and not only the config routes.
      if (req.method === "POST" && crossSiteWrite(req)) return json(res, 403, { error: { message: "Forbidden origin" } });
      if (!takeAgentPath(req)) return json(res, 404, { error: { message: "Not found" } });
      let url;
      try {
        url = new URL(req.url || "/", "http://127.0.0.1");
      } catch {
        return json(res, 400, { error: { message: "Invalid URL" } });
      }
      const rawPath = rawRequestPath(req.url);
      if (rawPathIsProfileScoped(rawPath) && !normalizedProfilePathAllowed(url.pathname)) {
        return json(res, 404, { error: { message: "Not found" } });
      }
      const scoped = scopedPath(url.pathname, config);
      if (scoped.error) return json(res, 404, { error: { message: "Not found" } });
      const pathname = scoped.pathname;
      if (scoped.profile) req.headers["x-stingy-profile"] = scoped.profile;
      delete req.headers["x-stingy-sidecar"];
      delete req.headers["x-stingy-baseline-model"];

      if (!config.runtime.tunnel && bindIsLoopback(config.runtime.host) && !hostIsLocal(req.headers.host)) {
        return json(res, 403, { error: { message: "Forbidden host" } });
      }
      if (req.method === "POST" && scopedApiPath(pathname)) {
        res.once("close", () => raiseAlerts(loadState(), config));
        const agent = resolveAgent(req.headers);
        // Subscription turns are paused too: pausing means the agent should do nothing.
        if (agentPaused(config, agent)) {
          req.resume();
          return sendStop(res, pausedStop(agent), pathname.endsWith("/messages") ? "anthropic" : isGeminiPath(pathname) ? "gemini" : "openai");
        }
      }
      // Claude Code probes the gateway before it has sent any credential.
      if (req.method === "HEAD" && pathname === "/api/hello" && claudeSubEnabled(config) && isDirectLoopback(req, config)) {
        res.writeHead(204, securityHeaders());
        res.end();
        return;
      }
      // Subscription traffic is handled here and never reaches the routes below, which spend API keys.
      // Profile-scoped paths ask for routing, so they keep the normal key check.
      const subRoute = scoped.profile ? "" : claudeSubRoute(req, pathname, config);
      if (subRoute) {
        if (!isDirectLoopback(req, config)) {
          return json(res, 403, { type: "error", error: { type: "permission_error", message: "Subscription passthrough is local-only" } });
        }
        return await handleClaudeSub(req, res, config, subRoute, {
          readBodyBytes,
          finishTooLarge,
          keepWarm,
          offload: (parsed, target, onUnavailable) => offloadClaudeTurn(req, res, config, parsed, target, onUnavailable),
        });
      }
      const codexRoute = scoped.profile ? "" : codexSubRoute(req, pathname, config);
      if (codexRoute) {
        if (!isDirectLoopback(req, config)) {
          return json(res, 403, { error: { type: "permission_error", message: "Subscription passthrough is local-only" } });
        }
        return await handleCodexSub(req, res, config, codexRoute, { readBodyBytes, finishTooLarge });
      }
      // Gemini clients send their key in x-goog-api-key.
      const clientKey = isGeminiPath(pathname) ? geminiClientKey(req) : extractKey(req);
      if (authRequired(config, pathname) && !keysMatch(clientKey, config.runtime.proxyApiKey)) {
        return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
      }
      if (config.runtime.tunnel && (pathname === "/" || pathname === "/health") && !hostIsLocal(req.headers.host) && config.runtime.proxyApiKey) {
        if (!keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Auth required for remote dashboard access" } });
        }
      }

      if (req.method === "GET" && (pathname === "/health" || pathname === "/api/stats")) {
        return json(res, 200, healthPayload(config, keepWarm));
      }
      // Holds commands and file paths, so a forwarded request needs the key even without --tunnel.
      if (req.method === "GET" && pathname === "/api/ledger") {
        const keyed = config.runtime.proxyApiKey && keysMatch(extractKey(req), config.runtime.proxyApiKey);
        if (!keyed && !isDirectLoopback(req, config)) return json(res, 403, { error: { message: "Session ledger is local-only" } });
        return json(res, 200, { inject: config.settings?.sessionLedgerInject === true, sessions: ledgerSnapshot() });
      }
      // Holds project and file names, so it is guarded in the same way.
      if (req.method === "GET" && pathname === "/api/now") {
        const keyed = config.runtime.proxyApiKey && keysMatch(extractKey(req), config.runtime.proxyApiKey);
        if (!keyed && !isDirectLoopback(req, config)) return json(res, 403, { error: { message: "This view is local-only" } });
        return json(res, 200, { cards: readNow({ fleet: fleetRows(), watched: watchedAgents() }).map((card) => ({ ...card, text: cardText(card) })) });
      }
      if (req.method === "GET" && pathname === "/api/balances") {
        return json(res, 200, await readOpenRouterBalance(config));
      }
      if (pathname === "/api/config") {
        const blocked = configWriteBlocked(req, config);
        if (blocked) return json(res, 403, { error: { message: blocked } });
        if (config.runtime.proxyApiKey && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
        }
        if (req.method === "GET") return json(res, 200, sanitizeConfig(config));
        if (req.method === "POST") {
          const contentType = String(req.headers["content-type"] || "");
          if (!/^application\/json\b/i.test(contentType)) {
            return json(res, 400, { error: { message: "Content-Type must be application/json" } });
          }
          let raw;
          try {
            raw = await readBody(req, config.runtime.maxBodyBytes);
          } catch (err) {
            return json(res, err.status || 400, { error: { message: err.message } });
          }
          let parsed;
          try {
            parsed = JSON.parse(raw || "{}");
          } catch {
            return json(res, 400, { error: { message: "Malformed JSON body" } });
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return json(res, 400, { error: { message: "Request body must be a JSON object" } });
          }
          try {
            const saved = saveLiveConfig(config, parsed);
            return json(res, 200, { ok: true, config: saved });
          } catch (err) {
            return json(res, 400, { error: { message: err.message || "invalid config" } });
          }
        }
        return json(res, 405, { error: { message: "Method not allowed" } });
      }
      if (pathname === "/api/keys") {
        const blocked = configWriteBlocked(req, config);
        if (blocked) return json(res, 403, { error: { message: blocked } });
        if (config.runtime.proxyApiKey && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
        }
        if (req.method !== "POST") return json(res, 405, { error: { message: "Method not allowed" } });
        const contentType = String(req.headers["content-type"] || "");
        if (!/^application\/json\b/i.test(contentType)) {
          return json(res, 400, { error: { message: "Content-Type must be application/json" } });
        }
        let raw;
        try {
          raw = await readBody(req, config.runtime.maxBodyBytes);
        } catch (err) {
          return json(res, err.status || 400, { error: { message: err.message } });
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || "{}");
        } catch {
          return json(res, 400, { error: { message: "Malformed JSON body" } });
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json(res, 400, { error: { message: "Request body must be a JSON object" } });
        }
        try {
          const saved = applyProviderApiKey(config, parsed);
          const touchesOpenRouter = (config.providers || []).some((provider) => {
            if (provider.apiKeyEnv !== saved.envVar) return false;
            return isOpenRouterUrl(provider.baseUrl);
          });
          if (touchesOpenRouter) invalidateBalanceCache();
          return json(res, 200, saved);
        } catch (err) {
          return json(res, err.status || 400, { error: { message: err.message || "invalid key update" } });
        }
      }
      if (req.method === "POST" && (pathname === "/dashboard/cooldowns/reset" || pathname === "/api/reset-cooldowns")) {
        const blocked = configWriteBlocked(req, config);
        if (blocked) return json(res, 403, { error: { message: blocked } });
        if (config.runtime.proxyApiKey && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
        }
        clearCooldowns(loadState());
        flushStateSync();
        return json(res, 200, healthPayload(config, keepWarm));
      }
      if (req.method === "GET" && pathname === "/v1/models") {
        return json(res, 200, modelsPayload(config));
      }
      if (req.method === "GET" && (pathname === "/" || pathname === "/dashboard.html")) {
        const html = fs.readFileSync(DASHBOARD);
        res.writeHead(200, securityHeaders({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }));
        res.end(html);
        return;
      }
      if (req.method === "GET" && STATIC_ASSETS[pathname]) {
        sendStatic(res, STATIC_ASSETS[pathname]);
        return;
      }
      if (req.method === "POST" && pathname === "/hook/post-tool") {
        const blocked = configWriteBlocked(req, config);
        if (blocked || (req.headers.origin && !hostIsLocal(req.headers.host))) {
          return json(res, 403, { error: { message: blocked || "Hook endpoint is local-only" } });
        }
        if (!hostIsLocal(req.headers.host) || !remoteIsLoopback(req)) {
          return json(res, 403, { error: { message: "Hook endpoint is local-only" } });
        }
        if (config.runtime.proxyApiKey && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
        }
        let raw;
        try {
          raw = await readBody(req, config.runtime.maxBodyBytes);
        } catch (err) {
          return json(res, err.status || 400, { error: { message: err.message } });
        }
        let parsed;
        try {
          parsed = JSON.parse(raw || "{}");
        } catch {
          return json(res, 200, {});
        }
        const result = handleHookEvent({ target: "claude", event: "post-tool", payload: parsed, config, persistMetrics: false });
        const state = loadState();
        startDay(state);
        state.totals.hookCallsCount = (state.totals.hookCallsCount || 0) + 1;
        state.totals.hookTokensSaved = (state.totals.hookTokensSaved || 0) + Math.max(0, result.stats?.savedChars ? Math.ceil(result.stats.savedChars / 3) : 0);
        flushStateSync();
        return json(res, 200, result.stdout || {});
      }
      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        return await handleChat(req, res, config, { anthropic: false });
      }
      if (req.method === "POST" && (pathname === "/v1/messages" || pathname === "/messages")) {
        return await handleChat(req, res, config, { anthropic: true, keepWarm });
      }
      const gemini = req.method === "POST" ? geminiRoute(pathname) : null;
      if (gemini) return await handleGemini(req, res, config, gemini, { readBodyBytes, finishTooLarge });
      if (req.method === "POST" && pathname === "/v1/responses") {
        return await handleResponses(req, res, config);
      }
      json(res, 404, { error: { message: "Not found" } });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: { message: redactLogText(err.message || "internal error") } });
      else res.end();
    }
  }

export function listenProxy(config) {
  if (config.runtime.tunnel && !config.runtime.proxyApiKey) {
    return Promise.reject(new Error("PROXY_API_KEY is required with --tunnel"));
  }
  if (!bindIsLoopback(config.runtime.host) && !config.runtime.proxyApiKey) {
    return Promise.reject(new Error("PROXY_API_KEY is required when binding to a non-loopback host"));
  }
  const server = createProxyServer(config);
  const listenHost = String(config.runtime.host || "").trim().toLowerCase() === "localhost"
    ? "127.0.0.1"
    : config.runtime.host;
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      const where = `${config.runtime.host}:${config.runtime.port}`;
      reject(new Error(err.code === "EADDRINUSE" ? `Port already in use at ${where}` : `Could not listen on ${where}: ${err.message}`));
    });
    server.listen(config.runtime.port, listenHost, () => resolve(server));
  });
}
