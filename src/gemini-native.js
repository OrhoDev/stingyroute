// Inbound native Gemini API: /v1beta/models/{model}:generateContent, :streamGenerateContent and :countTokens.
// The body and the reply pass through untranslated, so thought signatures and every other field survive both ways,
// and streamed events reach the client as they arrive. Only providers that speak native Gemini can serve it.
// The one change made to a request is trimming tool output, the same way every turn, so cached prefixes stay equal.
// API key or gateway auth only: Gemini CLI's Google login uses another API and stays on hooks and `stingyroute mcp`.
import crypto from "node:crypto";
import path from "node:path";
import { resolveApiKey } from "./config.js";
import { limitMessage, spentLimit } from "./agent-budgets.js";
import { admitAgent, conversationLane, laneFor, sendStop } from "./agent-guard.js";
import { checkHistoryLoop } from "./loop-guard.js";
import { optimizeNativeAnthropicTrailing } from "./optimizer.js";
import { runtimeIdentity } from "./runtimes.js";
import { applyCooldown, budgetOnlyHeld, effectiveRoutingMode, headerHasFlag, isForwardedModelFree, quotaKey, resolveAgent, resolveCost, shouldFailover, skipReason } from "./router.js";
import { loadState, recordCompletion, recordLoopBlock, recordOutput, recordRequestStart, reserveBudget } from "./state.js";
import { NO_READ_BLOB_MAX_CHARS, clientHeaders, relay, spliceJson } from "./passthrough-common.js";
import { fleetIdentity, recordFleetTurn } from "./fleet.js";
import { noteWake } from "./wake.js";
import { filterArrivals } from "./arrival-filters.js";
import { createSplitMeter } from "./output-waste.js";
import { noteClientRequest } from "./mcp-bloat.js";
import { priceFor, shadowFor } from "./pricing.js";
import { redactLogText, redactSecrets } from "./redact.js";
import { estimateTokensFromBody } from "./tokens.js";

const ROUTE = /^\/v1beta\/models\/([^/]+):(generateContent|streamGenerateContent|countTokens)$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GOOGLE_HOST = "generativelanguage.googleapis.com";

export function geminiRoute(pathname) {
  const match = ROUTE.exec(pathname);
  if (!match) return null;
  let model;
  try {
    model = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return MODEL.test(model) ? { model, method: match[2] } : null;
}

export const isGeminiPath = (pathname) => pathname.startsWith("/v1beta/models/");

// The key the client authenticates to StingyRoute with.
export function geminiClientKey(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return String(req.headers["x-goog-api-key"] || req.headers["x-api-key"] || "").trim();
}

// The native API root of a provider, or "" when it has none. The shipped Gemini providers use Google's
// OpenAI-compatible path, which sits next to the native one.
export function nativeBase(provider) {
  let url;
  try {
    url = new URL(provider.baseUrl);
  } catch {
    return "";
  }
  if (url.hostname !== GOOGLE_HOST && provider.dialect !== "gemini") return "";
  return String(provider.baseUrl).replace(/\/+$/, "").replace(/\/openai$/, "");
}

function sendError(res, status, message, headers = {}) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const code = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED", 502: "UNAVAILABLE", 503: "UNAVAILABLE" }[status] || "INTERNAL";
  const payload = JSON.stringify({ error: { code: status, message, status: code } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

const OPAQUE_FIELDS = { inlineData: "data", inline_data: "data" };

// Redacts the strings of a request without touching signatures or inline media. Tool arguments and results have
// field names of their own, such as "data", so everything inside them is redacted.
function redactContents(value, parent = "", inTool = false) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactContents(item, parent, inTool));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => {
    const opaque = !inTool && typeof child === "string" && (key === "thoughtSignature" || key === "thought_signature" || OPAQUE_FIELDS[parent] === key);
    return [key, opaque ? child : redactContents(child, key, inTool || key === "args" || key === "response")];
  }));
}

function payloadFor(raw, body, provider, config) {
  if (!(config.settings?.redactSecretsOnFreeTiers && provider.isFree && provider.mayLogOrTrain)) return raw;
  const clean = redactContents(body);
  return JSON.stringify(clean) === JSON.stringify(body) ? raw : JSON.stringify(clean);
}

const partsOf = (body) => (Array.isArray(body.contents) ? body.contents : []).flatMap((turn) => (Array.isArray(turn?.parts) ? turn.parts.map((part) => ({ part, role: turn.role })) : []));

// The history in the two shapes the loop checks read. Calls without an id are paired with replies by name, in order.
function historyViews(body) {
  const loop = [];
  const errors = [];
  const open = new Map();
  const calls = new Map();
  let made = 0;
  for (const { part, role } of partsOf(body)) {
    if (part?.functionCall) {
      const { name = "", args = {} } = part.functionCall;
      const id = part.functionCall.id || `call_${(made += 1)}`;
      open.set(name, [...(open.get(name) || []), id]);
      loop.push({ role: "assistant", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
    } else if (part?.functionResponse) {
      const { name = "", response } = part.functionResponse;
      const waiting = open.get(name) || [];
      const id = part.functionResponse.id || waiting.shift() || "";
      calls.set(part.functionResponse, id);
      loop.push({ role: "tool", tool_call_id: id, content: "" });
      errors.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: response?.error != null }] });
    } else if (part?.text && role !== "model") {
      loop.push({ role: "user", content: part.text });
      errors.push({ role: "user", content: part.text });
    }
  }
  return { loop, errors, calls };
}

// Gemini CLI names no session, so a conversation is known by its opening message and the caller's key.
function laneOf(req, body, view) {
  const named = laneFor(req.headers, view);
  if (named) return named;
  const opening = (Array.isArray(body.contents) ? body.contents : []).find((turn) => turn?.role !== "model")?.parts;
  if (!opening) return null;
  const id = crypto.createHash("sha256").update(JSON.stringify([geminiClientKey(req), opening])).digest("hex").slice(0, 32);
  return conversationLane(runtimeIdentity(req.headers)?.client || "conversation", id);
}

const OUTPUT_FIELDS = ["output", "content", "result", "stdout"];

// Trims long tool output in place, with the same rules and setting as the Claude subscription path.
function trimTools(body, config) {
  const compression = config.settings?.passthroughCompression || "light";
  if (compression === "off" || !Array.isArray(body.contents)) return body;
  const declared = (Array.isArray(body.tools) ? body.tools : []).flatMap((tool) => tool?.functionDeclarations || []);
  const max = config.settings?.singleToolMaxChars ?? 12000;
  const settings = !declared.some((fn) => /(^|__)read_blob$/.test(String(fn?.name || ""))) && max > 0 ? { ...config.settings, singleToolMaxChars: Math.max(max, NO_READ_BLOB_MAX_CHARS) } : config.settings;
  const runtime = { compression, blobSpilloverDir: config.runtime?.blobSpilloverDir || path.join(process.cwd(), "blobs") };
  const args = new Map();
  let changed = false;
  const trim = (name, text) => {
    const probe = { messages: [{ role: "assistant", content: [{ type: "tool_use", id: "t", name, input: args.get(name) || {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: text }] }] };
    return optimizeNativeAnthropicTrailing(probe, settings, runtime).body.messages[1].content[0].content;
  };
  const contents = body.contents.map((turn) => {
    if (!Array.isArray(turn?.parts)) return turn;
    let touched = false;
    const parts = turn.parts.map((part) => {
      if (part?.functionCall) args.set(part.functionCall.name, part.functionCall.args);
      const reply = part?.functionResponse;
      if (!reply?.response || typeof reply.response !== "object") return part;
      const response = { ...reply.response };
      let edited = false;
      for (const field of OUTPUT_FIELDS) {
        if (typeof response[field] !== "string") continue;
        const next = trim(reply.name, response[field]);
        if (next === response[field]) continue;
        response[field] = next;
        edited = true;
      }
      if (!edited) return part;
      touched = true;
      return { ...part, functionResponse: { ...reply, response } };
    });
    if (!touched) return turn;
    changed = true;
    return { ...turn, parts };
  });
  return changed ? { ...body, contents } : body;
}

// The loop guard's answer, shaped as a model reply.
function sendBlocked(res, model, message, { stream, array }) {
  const reply = { candidates: [{ content: { role: "model", parts: [{ text: message }] }, finishReason: "STOP" }], modelVersion: model };
  const payload = stream ? `data: ${JSON.stringify(reply)}\r\n\r\n` : JSON.stringify(array ? [reply] : reply);
  res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

// The provider priced and judged as serving the model named in the URL.
function servingAs(provider, model, config) {
  const price = priceFor(model, config.providers);
  const listed = price ? { [model]: { inputCostPer1M: price.input, outputCostPer1M: price.output, cachedInputCostPer1M: price.cacheRead } } : {};
  const isFree = Boolean(provider.isFree) && (model === provider.model || isForwardedModelFree(provider, model, config));
  return { ...provider, model, configuredModel: provider.model, isFree, modelPrices: { ...listed, ...provider.modelPrices } };
}

// The profile and the providers that may serve this model, best first. A profile name picks from its waterfall and
// uses each provider's own model. Any other model is sent as named, to providers already set to it first.
function plan(config, headers, model) {
  const profiles = config.profiles || {};
  const scoped = String(headers["x-stingy-profile"] || "");
  const byName = Object.hasOwn(profiles, model);
  const profileName = byName ? model : Object.hasOwn(profiles, scoped) ? scoped : "auto";
  const profile = profiles[profileName];
  const native = (config.providers || []).filter((provider) => nativeBase(provider));
  const rank = (provider) => {
    const at = (profile?.waterfall || []).indexOf(provider.id);
    return (provider.model === model ? 0 : 1000) + (at < 0 ? 500 : at);
  };
  const listed = byName ? (profile.waterfall || []).map((id) => native.find((provider) => provider.id === id)).filter(Boolean) : [...native].sort((a, b) => rank(a) - rank(b));
  return { profileName, profile, providers: listed.map((provider) => servingAs(provider, byName ? provider.model : model, config)) };
}

function upstream(req, provider, method) {
  const sse = method === "streamGenerateContent" && new URL(req.url || "/", "http://127.0.0.1").searchParams.get("alt") === "sse";
  const headers = { "content-type": "application/json", accept: sse ? "text/event-stream" : "application/json", "accept-encoding": "identity" };
  // The client's own keys authenticate it to StingyRoute and are never sent on.
  const sent = clientHeaders(req);
  for (const name of ["user-agent", "x-goog-api-client"]) if (sent[name]) headers[name] = sent[name];
  Object.assign(headers, provider.extraHeaders || {}, { "x-goog-api-key": resolveApiKey(provider) });
  return { url: new URL(`${nativeBase(provider)}/models/${encodeURIComponent(provider.model)}:${method}${sse ? "?alt=sse" : ""}`), headers };
}

export async function handleGemini(req, res, config, route, { readBodyBytes, finishTooLarge }) {
  // A Google OAuth token means Google login, which this gateway does not proxy.
  if (geminiClientKey(req).startsWith("ya29.")) {
    return sendError(res, 401, "StingyRoute serves Gemini API key or gateway auth only. With a Google login, use stingyroute hook and stingyroute mcp instead.");
  }
  let raw;
  try {
    raw = (await readBodyBytes(req, config.runtime.maxBodyBytes)).toString("utf8");
  } catch (err) {
    if (err.status === 413) return finishTooLarge(req, res);
    return sendError(res, err.status || 400, "Could not read the request body");
  }
  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return sendError(res, 400, "Malformed JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return sendError(res, 400, "Request body must be a JSON object");

  const counting = route.method === "countTokens";
  const headers = req.headers;
  const agent = resolveAgent(headers);
  const state = loadState();
  const { profileName, profile, providers } = plan(config, headers, route.model);
  const keyed = providers.filter((provider) => resolveApiKey(provider));
  if (counting) {
    // Counting costs nothing, so no budget applies. Without a Gemini provider the count is an estimate.
    if (!keyed.length) {
      const payload = JSON.stringify({ totalTokens: estimateTokensFromBody(body) });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
      return res.end(payload);
    }
    const provider = keyed[0];
    const target = upstream(req, provider, route.method);
    return relay(req, res, config, {
      url: target.url, headers: target.headers, payload: payloadFor(raw, body, provider, config), stream: false,
      responseHeaders, pickUsage: () => [],
      onUnreachable: (err) => sendError(res, 502, `Could not reach Gemini: ${redactLogText(err.code || err.message)}`),
    });
  }

  if (!providers.length) return sendError(res, 404, `No native Gemini provider can serve ${route.model}. Add a provider on ${GOOGLE_HOST} or with dialect "gemini".`);
  const views = historyViews(body);
  const stop = admitAgent(laneOf(req, body, { messages: views.errors }), { body: { messages: views.errors }, settings: config.settings, res, paid: true });
  if (stop) return sendStop(res, stop, "gemini");
  const stream = route.method === "streamGenerateContent";
  const sse = stream && new URL(req.url || "/", "http://127.0.0.1").searchParams.get("alt") === "sse";
  const history = checkHistoryLoop(views.loop, config.settings);
  if (history.blocked) {
    recordLoopBlock(state);
    return sendBlocked(res, route.model, history.message, { stream: sse, array: stream && !sse });
  }
  noteWake(headers, body, config.settings, { model: route.model });

  let trimmed = filterArrivals(body, { headers, blobDir: config.runtime?.blobSpilloverDir, trimCompression: config.settings?.passthroughCompression || "light" }).body;
  try {
    trimmed = trimTools(trimmed, config);
  } catch (err) {
    // Trimming is optional. A full disk must not fail the turn.
    console.log(`[gemini] trim skipped: ${redactLogText(err.message)}`);
  }
  // Only the trimmed strings are rewritten, so thought signatures and numbers keep their bytes.
  const spliced = trimmed === body ? raw : spliceJson(raw, body, trimmed);
  const sentRaw = spliced ?? raw;
  const sentBody = spliced == null ? body : trimmed;

  const routingMode = effectiveRoutingMode(config, profile, headers);
  const estimatedTokens = estimateTokensFromBody(body);
  const skipped = [];
  const eligible = [];
  for (const candidate of providers) {
    const reason = skipReason(candidate, {
      config, profile, profileName, agent, state, now: Date.now(), headers, estimatedTokens, routingMode,
      bodyBytes: Buffer.byteLength(raw),
      hasTools: Array.isArray(body.tools) && body.tools.length > 0,
      freeOnly: routingMode === "free-only" || Boolean(config.runtime?.freeOnly) || headerHasFlag(headers, "x-stingy-free-only"),
    });
    if (reason) skipped.push({ id: candidate.id, reason });
    else eligible.push(candidate);
  }
  if (!eligible.length) {
    const reasons = skipped.map((row) => row.reason);
    if (reasons.includes("budget") && budgetOnlyHeld(state, config, profile, profileName, agent, routingMode)) {
      return sendError(res, 429, "The paid budget is held by a request still in flight. Try again shortly.", { "retry-after": "5" });
    }
    if (reasons.some((reason) => ["budget", "max-request-cost", "free_only"].includes(reason))) {
      const message = reasons.includes("budget") ? limitMessage(spentLimit({ state, config, profile, profileName, agent, routingMode }))
        : reasons.includes("max-request-cost") ? "max_request_cost_exceeded: uncached worst-case input cost exceeds maxRequestCostUsd."
          : "Paid providers are disabled for this request.";
      return sendStop(res, { kind: "daily_budget", message }, "gemini");
    }
    return sendError(res, 503, `No eligible Gemini provider (${[...new Set(reasons)].join(", ")}).`);
  }

  const failovers = [];
  for (const [index, provider] of eligible.entries()) {
    // A request in flight elsewhere may have taken the budget since the list was built.
    if (index && skipReason(provider, { config, profile, profileName, agent, state, now: Date.now(), headers, estimatedTokens, routingMode, bodyBytes: Buffer.byteLength(raw) })) continue;
    const last = index === eligible.length - 1;
    const next = await attempt(req, res, config, { route, state, provider, profileName, agent, routingMode, headers, body: sentBody, raw: sentRaw, estimatedTokens, skipped, failovers, sse, last });
    if (!next || res.destroyed) return;
    failovers.push({ id: provider.id, reason: next });
  }
  if (!res.headersSent) sendError(res, 503, "No Gemini provider could take the request.");
}

// Sends to one provider. Returns why the next should be tried, or "" when the client has its answer.
async function attempt(req, res, config, turn) {
  const { route, state, provider, profileName, agent, routingMode, headers, body, raw, estimatedTokens, skipped, failovers, sse: stream, last } = turn;
  const release = provider.isFree ? () => {} : reserveBudget(agent, profileName);
  recordRequestStart(state, quotaKey(provider), provider.resetUtcHour ?? 0, estimatedTokens);
  const meter = createSplitMeter();
  const target = upstream(req, provider, route.method);
  let next = "";
  let status = 0;
  let replyHeaders = {};
  try {
    await relay(req, res, config, {
      url: target.url,
      headers: target.headers,
      payload: payloadFor(raw, body, provider, config),
      stream,
      onStatus: (code) => { status = code; },
      takeOver: (code, all) => {
        if (last || !shouldFailover(code, "")) return false;
        if (code === 429) applyCooldown(state, provider, config.settings, code, all, "");
        next = `http-${code}`;
        return true;
      },
      responseHeaders: (all) => {
        replyHeaders = all;
        return responseHeaders(all);
      },
      // The last usageMetadata wins.
      pickUsage: (event) => [event].flat().map((item) => item?.usageMetadata),
      observe: (event) => [event].flat().forEach((item) => meter.observe(openaiShape(item))),
      onDone: (usage) => record(config, { state, provider, requestedModel: route.model, profileName, agent, routingMode, headers, body, estimatedTokens, skipped, failovers, meter }, usage),
      onUnreachable: (err) => {
        if (next) return;
        if (!last && !res.headersSent && !res.destroyed) next = "error";
        else sendError(res, 502, `Could not reach Gemini: ${redactLogText(err.code || err.message)}`);
      },
    });
  } finally {
    release();
  }
  if (!next && status === 429) applyCooldown(state, provider, config.settings, status, replyHeaders, "");
  return next;
}

function responseHeaders(all) {
  const out = {};
  for (const name of ["content-type", "content-length", "retry-after"]) if (all[name] != null) out[name] = all[name];
  if (/event-stream/i.test(all["content-type"] || "")) out["cache-control"] = "no-cache";
  return out;
}

// Enough of the OpenAI shape for the output meter to size text, thinking and tool calls.
function openaiShape(payload) {
  const parts = payload?.candidates?.[0]?.content?.parts || [];
  const calls = parts.filter((part) => part?.functionCall).map((part) => ({ type: "function", function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args || {}) } }));
  const content = parts.filter((part) => part?.text && part.thought !== true).map((part) => part.text).join("");
  return { choices: [{ message: { content, ...(calls.length ? { tool_calls: calls } : {}) } }] };
}

function record(config, turn, reported) {
  const { state, provider, requestedModel, profileName, agent, routingMode, headers, body, estimatedTokens, skipped, failovers, meter } = turn;
  const cached = reported.cachedContentTokenCount || 0;
  const prompt = (reported.promptTokenCount || 0) + (reported.toolUsePromptTokenCount || 0) || estimatedTokens;
  const completion = (reported.candidatesTokenCount || 0) + (reported.thoughtsTokenCount || 0);
  const usage = { prompt, completion, cached, cacheWrite: 0 };
  // `estimatedTokens` sized the request as the client sent it, so the difference is what trimming removed.
  const stripped = Math.max(0, estimatedTokens - estimateTokensFromBody(body));
  const { costUsd, costSource } = resolveCost(provider, usage, config);
  const first = Array.isArray(body.contents) ? body.contents.find((item) => item?.role !== "model") : null;
  const fleet = fleetIdentity(headers, { messages: first ? [{ role: "user", content: first.parts }] : [] });
  meter.observeUsage(reported);
  noteClientRequest(headers, body);
  const sizes = { model: redactLogText(provider.model), inputTokens: Math.max(0, prompt - cached), cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: completion };
  recordFleetTurn(fleet, { ...sizes, costUsd });
  recordOutput(state, fleet, { ...sizes, isFree: Boolean(provider.isFree), meter }, config);
  const shadow = shadowFor({ runtime: config.runtime, providers: config.providers, model: requestedModel, rawTokens: prompt + stripped, promptTokens: prompt, cacheReadTokens: cached, outputTokens: completion });
  recordCompletion(state, {
    isFree: Boolean(provider.isFree), cachedTokens: cached, rawTokens: prompt + stripped, forwardedTokens: prompt, promptTokens: prompt, completionTokens: completion,
    costUsd, costSource, shadowUsd: shadow.usd, shadowBasis: shadow.basis, agent, profile: profileName, provider: provider.id,
    model: redactLogText(provider.model), route: [...failovers.map((row) => row.id), provider.id], failovers, routingMode, routeType: "gemini-native", skipReasons: skipped,
  });
  console.log(redactLogText(`[${agent}/${profileName}] ${provider.id}/${provider.model} | in:${prompt}(cached:${cached}) out:${completion} | gemini`));
}
