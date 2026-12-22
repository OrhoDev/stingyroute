import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadState, snapshotHealth, clearCooldowns, flushStateSync } from "./state.js";
import { apiKeyFor } from "./config.js";
import { checkHistoryLoop, checkResponseLoop, openaiBlockedJson, openaiBlockedSse, anthropicBlockedJson, anthropicBlockedSse } from "./loop-guard.js";
import { routeChat, finalizeStreamAccounting, iterateSse, sseToOpenAIResponse } from "./router.js";
import { anthropicRequestToOpenAI, openaiResponseToAnthropic, openaiJsonToAnthropicSse, openaiChunkToAnthropicEvents, formatAnthropicSse } from "./adapters/anthropic-front.js";
import { parseUsage } from "./adapters/openai.js";

const DASHBOARD = path.join(path.dirname(fileURLToPath(import.meta.url)), "dashboard.html");

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function originAllowed(origin) {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function hostIsLocal(hostHeader) {
  const host = String(hostHeader || "").split(":")[0].replace(/^\[|\]$/g, "");
  return !host || host === "localhost" || host === "127.0.0.1" || host === "::1";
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

function authRequired(config, pathname) {
  const key = config.runtime.proxyApiKey;
  if (!key) return false;
  if (pathname.startsWith("/v1/")) return true;
  if (config.runtime.tunnel && (pathname === "/" || pathname === "/health")) return true;
  return false;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        req.destroy();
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
  console.log(
    `[${entry.agent}/${entry.profileName}] ${entry.provider.id}/${entry.provider.model} | in:${usage.prompt || forwarded}(cached:${cached}) out:${usage.completion || 0} | saved:${saved}% | $${(entry.costUsd || 0).toFixed(4)} (shadow:$${(entry.shadowUsd || 0).toFixed(4)})`,
  );
}

async function collectUpstreamText(stream) {
  const chunks = [];
  for await (const piece of stream) chunks.push(piece);
  return Buffer.concat(chunks).toString("utf8");
}

function healthPayload(config) {
  const snap = snapshotHealth(loadState(), config);
  for (const provider of config.providers) {
    const quota = snap.quotas[provider.id];
    if (!quota) continue;
    quota.enabled = provider.enabled !== false;
    quota.isFree = Boolean(provider.isFree);
    quota.model = provider.model;
    quota.hasKey = Boolean(apiKeyFor(provider)) || provider.id === "ollama-local";
    quota.rpmLimit = provider.rpmLimit ?? null;
    quota.tpmLimit = provider.tpmLimit ?? null;
    quota.rpdLimit = provider.rpdLimit ?? null;
    quota.tpdLimit = provider.tpdLimit ?? null;
    quota.supportsTools = Boolean(provider.supportsTools);
    quota.supportsVision = Boolean(provider.supportsVision);
    quota.mayLogOrTrain = Boolean(provider.mayLogOrTrain);
  }
  snap.budgetUsd = config.runtime.dailyBudgetDefault;
  snap.tunnel = Boolean(config.runtime.tunnel);
  snap.envFile = config.runtime.envFile || null;
  snap.openRouterKey = Boolean(process.env.OPENROUTER_API_KEY);
  return snap;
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

  const openaiBody = anthropic ? anthropicRequestToOpenAI(parsed) : parsed;
  const stream = Boolean(parsed.stream);
  const history = checkHistoryLoop(openaiBody.messages, config.settings);
  if (history.blocked) {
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

  const result = await routeChat({ config, body: openaiBody, headers: req.headers, log: stream ? null : logLine });
  if (!result.stream) {
    if (result.status !== 200) return json(res, result.status, result.json);
    const loop = checkResponseLoop(openaiBody.messages, result.json, config.settings);
    if (loop.blocked) {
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
    if (anthropic) return json(res, 200, openaiResponseToAnthropic(result.json, parsed.model));
    return json(res, 200, result.json);
  }

  const sseText = await collectUpstreamText(result.upstream);
  const assembled = sseToOpenAIResponse(result.provider, sseText, result.provider.model);
  const loop = checkResponseLoop(openaiBody.messages, assembled, config.settings);
  if (loop.blocked) {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(anthropic ? anthropicBlockedSse(openaiBody.model, loop.message) : openaiBlockedSse(openaiBody.model, loop.message));
    return;
  }

  const usage = parseUsage(assembled.usage || {});
  finalizeStreamAccounting({ config, result, usage, log: logLine });

  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  if (result.dialect === "openai" && !anthropic) {
    res.end(sseText.endsWith("\n") ? sseText : `${sseText}\n`);
    return;
  }

  const events = iterateSse(sseText);
  const sseState = {};
  if (anthropic) {
    const frontState = {};
    for (const event of events) {
      const converted = result.convertChunk(event, sseState);
      if (!converted || converted.done) continue;
      res.write(formatAnthropicSse(openaiChunkToAnthropicEvents(converted.chunk, frontState)));
    }
    if (!frontState.started) {
      const anthropicJson = openaiResponseToAnthropic(assembled, parsed.model);
      res.end(openaiJsonToAnthropicSse(anthropicJson));
      return;
    }
    res.end();
    return;
  }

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

export function createProxyServer(config) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!originAllowed(req.headers.origin)) {
        return json(res, 403, { error: { message: "Forbidden origin" } });
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (authRequired(config, pathname) && !keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
        return json(res, 401, { error: { message: "Invalid or missing PROXY_API_KEY" } });
      }
      if ((pathname === "/" || pathname === "/health") && !hostIsLocal(req.headers.host) && config.runtime.proxyApiKey) {
        if (!keysMatch(extractKey(req), config.runtime.proxyApiKey)) {
          return json(res, 401, { error: { message: "Auth required for remote dashboard access" } });
        }
      }

      if (req.method === "GET" && pathname === "/health") {
        return json(res, 200, healthPayload(config));
      }
      if (req.method === "POST" && pathname === "/dashboard/cooldowns/reset") {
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
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (req.method === "POST" && pathname === "/v1/chat/completions") {
        return handleChat(req, res, config, { anthropic: false });
      }
      if (req.method === "POST" && pathname === "/v1/messages") {
        return handleChat(req, res, config, { anthropic: true });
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
  const server = createProxyServer(config);
  return new Promise((resolve) => {
    server.listen(config.runtime.port, config.runtime.host, () => resolve(server));
  });
}
