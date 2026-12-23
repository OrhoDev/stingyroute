import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadState, snapshotHealth, clearCooldowns, flushStateSync, recordLoopBlock } from "./state.js";
import { resolveApiKey, sanitizeConfig, saveLiveConfig, applyProviderApiKey } from "./config.js";
import { readOpenRouterBalance, invalidateBalanceCache } from "./balances.js";
import { imageCacheSize } from "./image-cache.js";
import { checkHistoryLoop, checkResponseLoop, openaiBlockedJson, openaiBlockedSse, anthropicBlockedJson, anthropicBlockedSse } from "./loop-guard.js";
import { routeChat, finalizeStreamAccounting, iterateSse, sseToOpenAIResponse } from "./router.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse } from "./adapters/anthropic-front.js";
import { responsesRequestToChat, chatResponseToResponses, streamChatToResponsesSse } from "./adapters/responses-front.js";
import { parseUsage, normalizeOpenAISse } from "./adapters/openai.js";
import { handleHookEvent, readHookState } from "./hook.js";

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

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, securityHeaders({
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  }));
  res.end(payload);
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

export function parseHostHeader(hostHeader) {
  const raw = String(hostHeader || "").trim().toLowerCase();
  if (!raw) return "";
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end === -1) return "";
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return "";
    return raw.slice(1, end);
  }
  const colon = raw.lastIndexOf(":");
  if (colon !== -1 && raw.indexOf(":") === colon) return raw.slice(0, colon);
  return raw;
}

export function hostIsLocal(hostHeader) {
  const host = parseHostHeader(hostHeader);
  if (!host) return false;
  const mapped = host.replace(/^::ffff:/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || mapped === "127.0.0.1";
}

function remoteIsLoopback(req) {
  const addr = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  return addr === "127.0.0.1" || addr === "::1" || addr === "localhost";
}

function hasForwardingHeaders(req) {
  return Boolean(req.headers["x-forwarded-for"] || req.headers["cf-connecting-ip"] || req.headers["x-real-ip"] || req.headers.forwarded);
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

function keysMatch(provided, expected) {
  const a = crypto.createHash("sha256").update(String(provided || "")).digest();
  const b = crypto.createHash("sha256").update(String(expected || "")).digest();
  return crypto.timingSafeEqual(a, b) && Boolean(expected) && Boolean(provided);
}

function bindIsLoopback(host) {
  const value = String(host || "").trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1" || value === "[::1]";
}

function authRequired(config, pathname) {
  const key = config.runtime.proxyApiKey;
  if (!key) return false;
  if (pathname.startsWith("/v1/")) return true;
  if (config.runtime.tunnel && (pathname === "/" || pathname === "/health" || pathname === "/api/balances")) return true;
  if (!bindIsLoopback(config.runtime.host) && (pathname === "/health" || pathname === "/api/balances" || pathname.startsWith("/api/") || pathname === "/dashboard/cooldowns/reset")) return true;
  return false;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function logLine(entry) {
  const usage = entry.usage || {};
  const raw = entry.optimized?.rawTokens || 0;
  const forwarded = entry.optimized?.forwardedTokens || 0;
  const saved = raw ? Math.max(0, Math.round((1 - forwarded / raw) * 100)) : 0;
  const cached = usage.cached || 0;
  const route = Array.isArray(entry.route) && entry.route.length > 1 ? entry.route.join(" -> ") : entry.provider.id;
  console.log(
    `[${entry.agent}/${entry.profileName}] ${route}/${entry.provider.model} | in:${usage.prompt || forwarded}(cached:${cached}) out:${usage.completion || 0} | saved:${saved}% | ${formatUsd(entry.costUsd)} (shadow:${formatUsd(entry.shadowUsd)})`,
  );
}

function formatUsd(value) {
  const amount = Number(value || 0);
  if (!amount) return "$0.00";
  if (Math.abs(amount) < 0.0001) return `$${amount.toFixed(6)}`;
  return `$${amount.toFixed(4)}`;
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

function healthPayload(config) {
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
  snap.shadowBillInputPer1M = config.runtime.shadowBillInputPer1M;
  snap.shadowBillOutputPer1M = config.runtime.shadowBillOutputPer1M;
  snap.tunnel = Boolean(config.runtime.tunnel);
  snap.budgetCaps = budgetCaps(loadState(), config);
  snap.freeOnly = snap.budgetCaps.length > 0;
  snap.nearCliff = Boolean(snap.recent?.[0]?.nearCliff);
  snap.maxRequestCostUsd = config.settings?.maxRequestCostUsd ?? null;
  snap.globalFreeTierMode = config.settings?.globalFreeTierMode || "profile";
  snap.imageCacheSize = imageCacheSize();
  snap.totals.imageCacheSize = snap.imageCacheSize;
  return snap;
}

function budgetCaps(state, config) {
  const day = snapshotHealth(state, config).today || { byAgent: {}, byProfile: {} };
  const caps = [];
  for (const [name, profile] of Object.entries(config.profiles || {})) {
    const budget = profile.dailyBudgetUsd ?? config.runtime.dailyBudgetDefault;
    const profileSpend = day.byProfile?.[name] || 0;
    if (profileSpend >= budget) caps.push({ scope: "profile", id: name, spendUsd: profileSpend, budgetUsd: budget });
    for (const [agent, spend] of Object.entries(day.byAgent || {})) {
      if (spend >= budget) caps.push({ scope: "agent", id: agent, profile: name, spendUsd: spend, budgetUsd: budget });
    }
  }
  return caps;
}

function crossSiteWrite(req) {
  const site = req.headers["sec-fetch-site"];
  return Boolean(site) && site !== "same-origin" && site !== "none";
}

function modelsPayload(config) {
  const data = [];
  for (const id of Object.keys(config.profiles)) {
    data.push({ id, object: "model", owned_by: "stingyroute-profile" });
  }
  for (const provider of config.providers) {
    if (provider.enabled === false) continue;
    data.push({ id: provider.model, object: "model", owned_by: provider.id });
  }
  return { object: "list", data };
}

async function handleChat(req, res, config, { anthropic }) {
  const abort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abort.abort();
  };
  req.on("aborted", onClose);
  res.on("close", onClose);
  let raw;
  try {
    raw = await readBody(req, config.runtime.maxBodyBytes);
  } catch (err) {
    json(res, err.status || 400, { error: { message: err.message } });
    if (err.status === 413) req.destroy();
    return;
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
  if (!Array.isArray(parsed.messages) || parsed.messages.some((msg) => !msg || typeof msg !== "object" || Array.isArray(msg))) {
    return json(res, 400, { error: { message: "messages must be an array of objects" } });
  }

  const openaiBody = anthropic ? anthropicRequestToOpenAI(parsed) : parsed;
  const stream = Boolean(parsed.stream);
  const history = checkHistoryLoop(openaiBody.messages, config.settings);
  if (history.blocked) {
    recordLoopBlock(loadState());
    if (anthropic && stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(anthropicBlockedSse(openaiBody.model, history.message));
      return;
    }
    if (anthropic) return json(res, 200, anthropicBlockedJson(openaiBody.model, history.message));
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(openaiBlockedSse(openaiBody.model, history.message));
      return;
    }
    return json(res, 200, openaiBlockedJson(openaiBody.model, history.message));
  }

  const result = await routeChat({ config, body: openaiBody, headers: req.headers, log: stream ? null : logLine, signal: abort.signal });
  if (abort.signal.aborted) {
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
      return json(res, result.status, result.json);
    }
    const loop = checkResponseLoop(openaiBody.messages, result.json, config.settings);
    if (loop.blocked) {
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
    if (anthropic) return json(res, 200, openaiResponseToAnthropic(result.json, parsed.model));
    return json(res, 200, result.json);
  }

  let sseText;
  try {
    sseText = await collectUpstreamText(result.upstream);
  } catch (err) {
    if (abort.signal.aborted) {
      const partial = err.partialText || "";
      const assembled = partial ? sseToOpenAIResponse(result.provider, partial, result.provider.model) : { id: "", usage: {} };
      finalizeStreamAccounting({
        config,
        result,
        usage: {
          ...(assembled.usage || {}),
          prompt_tokens: assembled.usage?.prompt_tokens || result.estimated || result.rawEstimate || 0,
          completion_tokens: assembled.usage?.completion_tokens || 0,
          id: assembled.id || "",
        },
        log: null,
      });
      if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
      else res.end();
      return;
    }
    return json(res, 502, { error: { message: err.message || "upstream stream failed", type: "upstream_error" } });
  }
  if (result.dialect === "openai") sseText = normalizeOpenAISse(sseText);
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const usage = parseUsage(assembled.usage || {});
  if (assembled.id) usage.id = assembled.id;
  finalizeStreamAccounting({ config, result, usage, log: logLine });
  const loop = checkResponseLoop(openaiBody.messages, assembled, config.settings);
  if (loop.blocked) {
    recordLoopBlock(loadState());
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(anthropic ? anthropicBlockedSse(openaiBody.model, loop.message) : openaiBlockedSse(openaiBody.model, loop.message));
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  if (result.dialect === "openai" && !anthropic) {
    res.end(sseText.endsWith("\n") ? sseText : `${sseText}\n`);
    return;
  }

  if (anthropic) {
    res.end(openaiJsonToAnthropicSse(openaiResponseToAnthropic(assembled, parsed.model)));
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
    raw = await readBody(req, config.runtime.maxBodyBytes);
  } catch (err) {
    json(res, err.status || 400, { error: { message: err.message } });
    if (err.status === 413) req.destroy();
    return;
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
  const history = checkHistoryLoop(openaiBody.messages, config.settings);
  if (history.blocked) {
    recordLoopBlock(loadState());
    const blocked = openaiBlockedJson(openaiBody.model, history.message);
    if (stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(streamChatToResponsesSse(blocked, parsed.model || openaiBody.model));
      return;
    }
    return json(res, 200, chatResponseToResponses(blocked, parsed.model || openaiBody.model));
  }

  const result = await routeChat({ config, body: openaiBody, headers: req.headers, log: stream ? null : logLine, signal: abort.signal });
  if (abort.signal.aborted) {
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
      return json(res, result.status, result.json);
    }
    const loop = checkResponseLoop(openaiBody.messages, result.json, config.settings);
    if (loop.blocked) {
      recordLoopBlock(loadState());
      const blocked = openaiBlockedJson(openaiBody.model, loop.message);
      if (stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(streamChatToResponsesSse(blocked, parsed.model || openaiBody.model));
        return;
      }
      return json(res, 200, chatResponseToResponses(blocked, parsed.model || openaiBody.model));
    }
    return json(res, 200, chatResponseToResponses(result.json, parsed.model || openaiBody.model));
  }

  let sseText;
  try {
    sseText = await collectUpstreamText(result.upstream);
  } catch (err) {
    if (abort.signal.aborted) {
      const partial = err.partialText || "";
      const assembled = partial ? sseToOpenAIResponse(result.provider, partial, result.provider.model) : { id: "", usage: {} };
      finalizeStreamAccounting({
        config,
        result,
        usage: {
          ...(assembled.usage || {}),
          prompt_tokens: assembled.usage?.prompt_tokens || result.estimated || result.rawEstimate || 0,
          completion_tokens: assembled.usage?.completion_tokens || 0,
          id: assembled.id || "",
        },
        log: null,
      });
      if (!res.headersSent) json(res, 499, { error: { message: "client closed request" } });
      else res.end();
      return;
    }
    return json(res, 502, { error: { message: err.message || "upstream stream failed", type: "upstream_error" } });
  }
  if (result.dialect === "openai") sseText = normalizeOpenAISse(sseText);
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const usage = parseUsage(assembled.usage || {});
  if (assembled.id) usage.id = assembled.id;
  finalizeStreamAccounting({ config, result, usage, log: logLine });
  const loop = checkResponseLoop(openaiBody.messages, assembled, config.settings);
  if (loop.blocked) {
    recordLoopBlock(loadState());
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(streamChatToResponsesSse(openaiBlockedJson(openaiBody.model, loop.message), parsed.model || openaiBody.model));
    return;
  }

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  res.end(streamChatToResponsesSse(assembled, parsed.model || openaiBody.model));
}

export function createProxyServer(config) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!originAllowed(req.headers.origin, config)) {
        return json(res, 403, { error: { message: "Forbidden origin" } });
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (!config.runtime.tunnel && bindIsLoopback(config.runtime.host) && !hostIsLocal(req.headers.host)) {
        return json(res, 403, { error: { message: "Forbidden host" } });
      }
      if (authRequired(config, pathname) && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
        return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
      }
      if (config.runtime.tunnel && (pathname === "/" || pathname === "/health") && !hostIsLocal(req.headers.host) && config.runtime.proxyApiKey) {
        if (!keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Auth required for remote dashboard access" } });
        }
      }

      if (req.method === "GET" && pathname === "/health") {
        return json(res, 200, healthPayload(config));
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
          if (crossSiteWrite(req)) return json(res, 403, { error: { message: "Forbidden origin" } });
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
        if (crossSiteWrite(req)) return json(res, 403, { error: { message: "Forbidden origin" } });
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
            try {
              return new URL(String(provider.baseUrl || "")).hostname === "openrouter.ai";
            } catch {
              return false;
            }
          });
          if (touchesOpenRouter) invalidateBalanceCache();
          return json(res, 200, saved);
        } catch (err) {
          return json(res, err.status || 400, { error: { message: err.message || "invalid key update" } });
        }
      }
      if (req.method === "POST" && (pathname === "/dashboard/cooldowns/reset" || pathname === "/api/reset-cooldowns")) {
        if (crossSiteWrite(req)) return json(res, 403, { error: { message: "Forbidden origin" } });
        if (config.runtime.proxyApiKey && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
        }
        clearCooldowns(loadState());
        flushStateSync();
        return json(res, 200, healthPayload(config));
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
        state.totals.hookCallsCount = (state.totals.hookCallsCount || 0) + 1;
        state.totals.hookTokensSaved = (state.totals.hookTokensSaved || 0) + Math.max(0, result.stats?.savedChars ? Math.ceil(result.stats.savedChars / 3) : 0);
        flushStateSync();
        return json(res, 200, result.stdout || {});
      }
      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        return await handleChat(req, res, config, { anthropic: false });
      }
      if (req.method === "POST" && pathname === "/v1/messages") {
        return await handleChat(req, res, config, { anthropic: true });
      }
      if (req.method === "POST" && pathname === "/v1/responses") {
        return await handleResponses(req, res, config);
      }
      json(res, 404, { error: { message: "Not found" } });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: { message: err.message || "internal error" } });
      else res.end();
    }
  });
  return server;
}

export function listenProxy(config) {
  if (!bindIsLoopback(config.runtime.host) && !config.runtime.proxyApiKey) {
    return Promise.reject(new Error("PROXY_API_KEY is required when binding to a non-loopback host"));
  }
  const server = createProxyServer(config);
  return new Promise((resolve, reject) => {
    server.once("error", (err) => {
      const where = `${config.runtime.host}:${config.runtime.port}`;
      reject(new Error(err.code === "EADDRINUSE" ? `Port already in use at ${where}` : `Could not listen on ${where}: ${err.message}`));
    });
    server.listen(config.runtime.port, config.runtime.host, () => resolve(server));
  });
}
