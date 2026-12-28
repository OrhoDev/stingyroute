// Codex CLI subscription passthrough: the native Responses protocol, straight to the ChatGPT Codex backend.
// The caller's ChatGPT token is used for the one upstream request and is never stored or logged.
import path from "node:path";
import { isDirectLoopback, keysMatch } from "./net-guard.js";
import { optimizeNativeResponsesTrailing } from "./optimizer.js";
import { dedupToolLines, lineDedupAllowed } from "./line-dedup.js";
import { laneKey } from "./affinity.js";
import { openaiBlockedJson } from "./loop-guard.js";
import { chatResponseToResponses, streamChatToResponsesSse } from "./adapters/responses-front.js";
import { loadState, recordLoopBlock, recordVisualLoopBlock, recordSubscriptionTurn, prefixFingerprint, recordCacheTurn, recordCacheBooster, recordCacheKeyRpm, recordOutput } from "./state.js";
import { injectLedger } from "./ledger.js";
import { injectPassthroughCacheKey, promotePassthroughInstructions, trackCacheKeyRequest } from "./cache-boosters.js";
import { redactLogText } from "./redact.js";
import { fleetIdentity, nativeAnatomy, recordFleetTurn } from "./fleet.js";
import { fallbackPrice, subscriptionSavings } from "./pricing.js";
import { createSplitMeter } from "./output-waste.js";
import { noteClientRequest, noteUpstreamRequest } from "./mcp-bloat.js";
import { applyComputerUse, checkVisualLoop } from "./computer-use.js";
import { guardedMessage, guardedReason } from "./auto-mode.js";
import { admitAgent, laneFor, sendStop } from "./agent-guard.js";
import { noteResponsesRequest } from "./ttl-advisor.js";
import { filterArrivals } from "./arrival-filters.js";
import { MIN_BODY_BYTES, NO_READ_BLOB_MAX_CHARS, clientHeaders, confirmedViewLoop, isOtherKey, loopbackOrigin, observeCompaction, observeSessionLedger, relay, spliceJson, trimmedPayload } from "./passthrough-common.js";
import { estimateTokensFromBody } from "./tokens.js";

const CHATGPT_ORIGIN = "https://chatgpt.com";
const CODEX_BASE_PATH = "/backend-api/codex";

const ROUTES = {
  "POST /v1/responses": "responses",
  "GET /v1/models": "models",
};

// Rate-limit, model and routing headers all matter to Codex, so only hop-by-hop and cookies are dropped.
const DROPPED_RESPONSE_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "trailer", "upgrade", "te", "proxy-authenticate", "set-cookie"]);

export function codexSubEnabled(config) {
  return config.settings?.subscriptionPassthrough?.codex === true;
}

// Codex CLI 0.178.0+ can send the gateway key in Authorization and the ChatGPT token here.
function chatgptToken(req) {
  const inference = String(req.headers["x-inference-authorization"] || "").trim();
  if (inference) return inference.replace(/^bearer\s+/i, "");
  const auth = String(req.headers.authorization || "");
  return auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
}

const JWT_SHAPE = /^eyJ[A-Za-z0-9_-]*\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const OPENAI_ISSUER = "https://auth.openai.com";

// The issuer named in a JWT, or "" when the token is not a readable JWT. The signature is not checked here: this only
// decides where the token may go, and ChatGPT verifies it.
function jwtIssuer(token) {
  const payload = JWT_SHAPE.exec(token)?.[1];
  if (!payload) return "";
  try {
    return String(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.iss || "").replace(/\/+$/, "");
  } catch {
    return "";
  }
}

// Other local clients send opaque tokens and JWTs from their own login, so require something only a ChatGPT sign-in
// carries. A JWT that names another issuer is never sent to ChatGPT, whatever headers come with it.
function looksLikeChatgpt(req, token) {
  const issuer = jwtIssuer(token);
  if (issuer) return issuer === OPENAI_ISSUER;
  return Boolean(req.headers["x-inference-authorization"] || req.headers["chatgpt-account-id"]);
}

// "" means this is not subscription traffic. Loopback is checked separately, so the server can answer 403.
export function codexSubRoute(req, pathname, config) {
  if (!codexSubEnabled(config)) return "";
  const route = ROUTES[`${req.method} ${pathname}`];
  if (!route) return "";
  // Claude Code also asks for /v1/models.
  if (route === "models" && (req.headers["anthropic-version"] || req.headers["anthropic-beta"])) return "";
  const token = chatgptToken(req);
  const proxyKey = config.runtime?.proxyApiKey;
  // An sk- key is an API key, which belongs on the routed API path.
  if (!token || /\s/.test(token) || token.startsWith("sk-") || isOtherKey(token, config) || !looksLikeChatgpt(req, token)) return "";
  if (keysMatch(String(req.headers["x-api-key"] || "").trim(), proxyKey)) return "";
  return route;
}

export function isCodexSubRequest(req, pathname, config) {
  return Boolean(codexSubRoute(req, pathname, config)) && isDirectLoopback(req, config);
}

export function codexUpstreamBase(config) {
  return `${loopbackOrigin(config.runtime?.codexPassthroughUrl) || CHATGPT_ORIGIN}${CODEX_BASE_PATH}`;
}

function upstreamHeaders(req, stream) {
  const headers = clientHeaders(req);
  headers.authorization = `Bearer ${chatgptToken(req)}`;
  headers.accept ||= stream ? "text/event-stream" : "application/json";
  return headers;
}

function responseHeaders(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name)));
}

const WAIT_NAME = /^(wait\w*|sleep|write_stdin)$/i;
const WAIT_INPUT = /(^|[;&|"'`]\s*)(sleep|Start-Sleep|wait|gh (run|pr checks))\b|\btools\.(wait\w*|sleep|write_stdin)\(/i;
const STILL_RUNNING = /^Script running with cell ID|^Process running with session ID|"session_id"\s*:\s*\d/m;

// The part of a result that says whether anything changed. Codex adds a new id and run time to every one, and an agent
// that waits for something still running is not in a loop, so those results never count as equal.
function comparableResult(item, call) {
  const parts = Array.isArray(item.output) ? item.output : [item.output ?? ""];
  const text = parts.map((part) => (typeof part === "string" ? part : part?.text ?? JSON.stringify(part))).join("\n");
  const input = call?.arguments ?? call?.input;
  if (STILL_RUNNING.test(text) || WAIT_NAME.test(call?.name || "") || WAIT_INPUT.test(typeof input === "string" ? input : JSON.stringify(input ?? ""))) return `waiting:${item.call_id}`;
  return text
    .replace(/^(Script \w+\n)?(Chunk ID: [^\n]*\n)?Wall time:? [^\n]*\n/, "$1")
    .replace(/"(chunk_id|wall_time_seconds)"\s*:\s*("[^"]*"|[\d.eE+-]+)/g, '"$1":0')
    .replace(/("metadata":\{"exit_code":-?\d+,"duration_seconds":)[\d.eE+-]+/g, (_, head) => `${head}0`);
}

// The loop guard reads OpenAI-shaped history. This view is for inspection only and is never sent.
function loopView(input) {
  const view = [];
  const calls = new Map();
  for (const item of input) {
    if (item?.type === "function_call" || item?.type === "custom_tool_call") {
      calls.set(item.call_id, item);
      view.push({ role: "assistant", tool_calls: [{ id: item.call_id, name: item.name, arguments: item.arguments ?? item.input }] });
    } else if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      view.push({ role: "tool", tool_call_id: item.call_id, content: comparableResult(item, calls.get(item.call_id)) });
    } else if (item?.role) {
      view.push({ role: item.role, content: "" });
    }
  }
  return view;
}

export function confirmedCodexLoop(input, settings) {
  if (!Array.isArray(input)) return { blocked: false };
  return confirmedViewLoop(loopView(input), settings);
}

// The compaction guard needs message text and unquoted outputs, which the loop view above leaves out.
function compactionView(body) {
  const view = body.instructions ? [{ role: "system", content: String(body.instructions) }] : [];
  let turn = null;
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.type === "function_call" || item?.type === "custom_tool_call") {
      // Parallel calls belong to one assistant turn.
      if (!turn) view.push(turn = { role: "assistant", tool_calls: [] });
      turn.tool_calls.push({ id: item.call_id, name: item.name, arguments: item.arguments ?? item.input });
    } else if (item?.type === "function_call_output" || item?.type === "custom_tool_call_output") {
      view.push({ role: "tool", tool_call_id: item.call_id, content: item.output ?? "" });
    } else if (item?.type === "compaction" || item?.type === "compaction_summary") {
      // The summary is encrypted, so stand in a marker that changes with it.
      turn = null;
      view.push({ role: "user", content: `The conversation was compacted. ${item.encrypted_content || ""}` });
    } else if (item?.role) {
      turn = null;
      view.push({ role: item.role, content: item.content });
    }
  }
  return view;
}

// MCP tools may be listed flat or grouped in a namespace.
function hasReadBlob(tools) {
  return Array.isArray(tools) && tools.some((tool) => /(^|__|\.)read_blob$/.test(String(tool?.name || "")) || hasReadBlob(tool?.tools));
}

function trimBody(body, config) {
  const settings = config.settings || {};
  const compression = settings.passthroughCompression || "light";
  if (compression === "off") return { body, tokensStripped: 0 };
  const max = settings.singleToolMaxChars ?? 12000;
  const trimSettings = !hasReadBlob(body.tools) && max > 0 ? { ...settings, singleToolMaxChars: Math.max(max, NO_READ_BLOB_MAX_CHARS) } : settings;
  try {
    return optimizeNativeResponsesTrailing(body, trimSettings, {
      compression,
      blobSpilloverDir: config.runtime?.blobSpilloverDir || path.join(process.cwd(), "blobs"),
    });
  } catch (err) {
    // Trimming is optional. A full disk must not fail the turn.
    console.log(`[codex-sub] trim skipped: ${redactLogText(err.message)}`);
    return { body, tokensStripped: 0 };
  }
}

function record(config, model, usage, meter, tokensStripped, { req, body, at } = {}) {
  const total = usage.input_tokens || 0;
  const cacheRead = usage.input_tokens_details?.cached_tokens || 0;
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens || 0;
  const output = usage.output_tokens || 0;
  const name = redactLogText(model || "").slice(0, 200);
  // OpenAI's input_tokens includes the cached and written tokens. State keeps the three apart.
  const uncached = Math.max(0, total - cacheRead - cacheWrite);
  recordSubscriptionTurn(loadState(), { mode: "codex-sub", model: name, inputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, tokensStripped, savings: subscriptionSavings({ model: name, tokensStripped, cacheReadTokens: cacheRead, providers: config.providers, fallback: fallbackPrice(config.runtime) }) });
  recordOutput(loadState(), body ? fleetIdentity(req.headers, body) : null, { model: name, inputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, meter }, config);
  if (body) {
    recordFleetTurn(fleetIdentity(req.headers, body), { model: name, inputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, anatomy: nativeAnatomy(body) }, at);
    const session = String(body.prompt_cache_key || req.headers.session_id || req.headers["session-id"] || "");
    recordCacheTurn({ session, fingerprint: prefixFingerprint("codex-sub", body), inputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }, at);
  }
  console.log(`[codex-sub] ${name} | in:${total}(cached:${cacheRead}) out:${output} | trimmed:${tokensStripped} | $0.00`);
}

function sendError(res, status, type, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const payload = JSON.stringify({ error: { type, message } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function forward(req, res, config, { route, payload, stream, onDone }) {
  const meter = createSplitMeter();
  const search = new URL(req.url || "/", "http://127.0.0.1").search;
  return relay(req, res, config, {
    url: new URL(`${codexUpstreamBase(config)}/${route}${search}`),
    headers: upstreamHeaders(req, stream),
    payload,
    stream,
    responseHeaders,
    pickUsage: (event) => [event.response?.usage, event.usage],
    observe: meter.observe,
    onDone: onDone && ((usage) => onDone(usage, meter)),
    onUnreachable: (err) => sendError(res, 502, "upstream_error", `Could not reach ChatGPT: ${redactLogText(err.code || err.message)}`),
  });
}

export async function handleCodexSub(req, res, config, route, { readBodyBytes, finishTooLarge }) {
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
      // Forwarded as received so the client sees the upstream's own error.
    }
  }
  noteClientRequest(req.headers, parsed);
  // These belong to a Claude model on Anthropic, never to ChatGPT.
  const guarded = guardedReason(parsed);
  if (guarded) return sendError(res, 400, "invalid_request_error", guardedMessage(guarded));
  const stop = admitAgent(laneFor(req.headers, parsed), { body: parsed, settings: config.settings, res });
  if (stop) return sendStop(res, stop, "openai");
  const looping = checkVisualLoop(parsed, { headers: req.headers, settings: config.settings });
  if (looping) {
    recordVisualLoopBlock(loadState());
    return sendStop(res, looping, "openai");
  }

  // A compressed or unreadable body goes through untouched.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return forward(req, res, config, { route, payload: raw, stream: true, onDone: (usage, meter) => record(config, "", usage, meter, 0) });
  }

  noteResponsesRequest(parsed, req.headers);
  const view = compactionView(parsed);
  const meta = {
    sessionId: String(parsed.prompt_cache_key || req.headers.session_id || req.headers["session-id"] || ""),
    client: req.headers["user-agent"],
  };
  const livelock = observeCompaction(view, config, meta);
  const ledger = observeSessionLedger(view, config, meta);
  const loop = livelock.blocked ? livelock : confirmedCodexLoop(parsed.input, config.settings);
  if (loop.blocked) {
    if (!livelock.blocked) recordLoopBlock(loadState());
    const blocked = openaiBlockedJson(parsed.model, loop.message);
    if (parsed.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(streamChatToResponsesSse(blocked, parsed.model));
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(chatResponseToResponses(blocked, parsed.model)));
    return;
  }

  const seen = applyComputerUse(parsed, { headers: req.headers, settings: config.settings, blobDir: config.runtime?.blobSpilloverDir || path.join(process.cwd(), "blobs") });
  const arrived = filterArrivals(seen, { headers: req.headers, blobDir: config.runtime?.blobSpilloverDir, trimCompression: config.settings?.passthroughCompression || "light" });
  let trimmed = trimBody(arrived.body, config);
  trimmed = { ...trimmed, tokensStripped: (trimmed.tokensStripped || 0) + arrived.savedTokens };
  if (lineDedupAllowed(parsed, laneKey(parsed, req.headers), config.settings)) {
    const deduped = dedupToolLines(trimmed.body);
    if (deduped !== trimmed.body) {
      const saved = estimateTokensFromBody(trimmed.body) - estimateTokensFromBody(deduped);
      trimmed = { ...trimmed, body: deduped, tokensStripped: (trimmed.tokensStripped || 0) + Math.max(0, saved) };
    }
  }
  let { payload, tokensStripped } = trimmedPayload(raw, parsed, trimmed);
  let sent = payload === raw ? parsed : trimmed.body;
  const noted = injectLedger(sent, ledger, { enabled: config.settings?.sessionLedgerInject === true });
  if (noted !== sent) {
    const text = spliceJson(String(payload), sent, noted);
    if (text != null) [payload, sent] = [text, noted];
  }
  const promoted = promotePassthroughInstructions(String(payload), sent, req.headers, config.settings);
  if (promoted) {
    ({ payload, body: sent } = promoted);
    recordCacheBooster(loadState(), "promoteGpt62Instructions");
  }
  // Diagnostics keep the body without an injected key, so sessions are grouped as the client names them.
  const turn = { req, body: sent, at: Date.now() };
  const injected = injectPassthroughCacheKey(String(payload), sent, req.headers, config.settings);
  if (injected) {
    ({ payload, body: sent } = injected);
    recordCacheBooster(loadState(), "injectPromptCacheKey");
  }
  if (typeof sent.prompt_cache_key === "string" && sent.prompt_cache_key) {
    recordCacheKeyRpm(loadState(), sent.prompt_cache_key, trackCacheKeyRequest(sent.prompt_cache_key));
  }
  noteUpstreamRequest(sent);
  return forward(req, res, config, {
    route,
    payload,
    stream: Boolean(parsed.stream),
    onDone: (usage, meter) => record(config, parsed.model, usage, meter, tokensStripped, turn),
  });
}
