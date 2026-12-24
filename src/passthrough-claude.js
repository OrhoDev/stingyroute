// Claude Code subscription passthrough: the native Anthropic protocol, straight to api.anthropic.com.
// The caller's Authorization header is used for the one upstream request and is never stored or logged.
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDirectLoopback, keysMatch } from "./net-guard.js";
import { optimizeNativeAnthropicTrailing } from "./optimizer.js";
import { checkHistoryLoop, anthropicBlockedJson, anthropicBlockedSse } from "./loop-guard.js";
import { loadState, recordLoopBlock, recordSubscriptionTurn } from "./state.js";
import { redactLogText } from "./redact.js";

const ANTHROPIC_ORIGIN = "https://api.anthropic.com";
// Long thinking turns can be silent for minutes before the first byte of a non-streamed reply.
const UPSTREAM_IDLE_MS = 10 * 60 * 1000;
// Anthropic accepts requests up to 32 MB, more than the routed API default.
const MIN_BODY_BYTES = 32 * 1024 * 1024;
const NO_READ_BLOB_MAX_CHARS = 48000;
const MAX_USAGE_BUFFER = 8 * 1024 * 1024;

const ROUTES = {
  "POST /v1/messages": "messages",
  "POST /messages": "messages",
  "POST /v1/messages/count_tokens": "count_tokens",
  "GET /v1/models": "models",
};

// Headers that belong to this hop or to StingyRoute. Everything else reaches Anthropic unchanged.
const LOCAL_REQUEST_HEADERS = new Set([
  "host", "connection", "keep-alive", "content-length", "transfer-encoding", "te", "trailer", "upgrade", "expect",
  "proxy-authorization", "proxy-connection", "accept-encoding", "cookie", "origin", "referer",
  "x-api-key", "x-inference-authorization",
]);

const RESPONSE_HEADERS = new Set(["content-type", "content-encoding", "content-length", "retry-after", "x-should-retry", "request-id"]);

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
  if (!token || keysMatch(token, proxyKey) || keysMatch(String(req.headers["x-api-key"] || "").trim(), proxyKey)) return "";
  const beta = req.headers["anthropic-beta"];
  if (route === "messages") return beta ? route : "";
  // Codex also asks for /v1/models, so require an Anthropic header to tell the two apart.
  return beta || req.headers["anthropic-version"] ? route : "";
}

export function isClaudeSubRequest(req, pathname, config) {
  return Boolean(claudeSubRoute(req, pathname, config)) && isDirectLoopback(req, config);
}

// The offload model for this request, or "" when it must stay on the subscription.
export function offloadTarget(req, config) {
  const hints = config.settings?.subscriptionPassthrough?.offloadHints;
  if (hints?.enabled !== true) return "";
  const requestClass = String(req.headers["x-claude-code-request-class"] || "").trim();
  if (!requestClass || requestClass === "main") return "";
  const listed = (hints.classes || []).includes(requestClass);
  const agent = requestClass === "subagent" && (hints.agentTypes || []).includes(String(req.headers["x-claude-code-agent-type"] || "").trim());
  return listed || agent ? hints.targetModel || "auto" : "";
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
  // Test seam, set in code only. It may point at this machine and nowhere else.
  const override = config.runtime?.anthropicPassthroughUrl;
  if (override) {
    const url = new URL(override);
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") return url.origin;
  }
  return ANTHROPIC_ORIGIN;
}

function upstreamHeaders(req, stream) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (LOCAL_REQUEST_HEADERS.has(name) || name.startsWith("x-stingy-") || name.startsWith("sec-")) continue;
    headers[name] = value;
  }
  headers["anthropic-version"] ||= "2023-06-01";
  headers.accept ||= stream ? "text/event-stream" : "application/json";
  // Plain bytes, so usage can be read and streamed events are not held back by compression.
  headers["accept-encoding"] = "identity";
  return headers;
}

function responseHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (RESPONSE_HEADERS.has(name) || name.startsWith("anthropic-")) out[name] = value;
  }
  return out;
}

// Reads token counts from a copy of the response. It never changes what the client receives.
function usageReader(headers) {
  const usage = {};
  const sse = /text\/event-stream/i.test(headers["content-type"] || "");
  const encoded = headers["content-encoding"] && headers["content-encoding"] !== "identity";
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const merge = (next) => {
    if (!next || typeof next !== "object") return;
    for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
      if (typeof next[key] === "number") usage[key] = next[key];
    }
  };
  const readLine = (line) => {
    if (!line.startsWith("data:") || !line.includes('"usage"')) return;
    try {
      const event = JSON.parse(line.slice(5));
      merge(event.message?.usage);
      merge(event.usage);
    } catch {
      // A malformed event only costs telemetry.
    }
  };
  return {
    push(chunk) {
      if (encoded || buffer.length > MAX_USAGE_BUFFER) return;
      buffer += decoder.write(chunk);
      if (!sse) return;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(readLine);
    },
    finish() {
      if (sse) readLine(buffer);
      else {
        try {
          merge(JSON.parse(buffer).usage);
        } catch {
          // Not JSON, or too large to keep.
        }
      }
      return usage;
    },
  };
}

function blockText(content) {
  if (typeof content === "string") return content;
  return JSON.stringify(content ?? "");
}

// The loop guard reads OpenAI-shaped history. This view is for inspection only and is never sent.
function loopView(messages) {
  const view = [];
  for (const msg of messages) {
    const blocks = Array.isArray(msg?.content) ? msg.content : [];
    if (msg?.role === "assistant") {
      const calls = blocks.filter((block) => block?.type === "tool_use").map((block) => ({ id: block.id, name: block.name, arguments: block.input }));
      view.push({ role: "assistant", tool_calls: calls });
      continue;
    }
    const results = blocks.filter((block) => block?.type === "tool_result");
    // Claude Code adds reminder text next to tool results, which does not start a new user turn.
    if (results.length) for (const block of results) view.push({ role: "tool", tool_call_id: block.tool_use_id, content: blockText(block.content) });
    else view.push({ role: msg?.role, content: "" });
  }
  return view;
}

// Blocking replaces the model's reply, so require identical results as well as identical calls.
// A repeated command whose output keeps changing is progress, such as polling a build.
export function confirmedLoop(messages, settings) {
  if (!Array.isArray(messages)) return { blocked: false };
  const view = loopView(messages);
  const history = checkHistoryLoop(view, settings);
  if (!history.blocked) return history;
  const results = view.filter((msg) => msg.role === "tool").slice(-history.count);
  const same = results.length === history.count && results.every((msg) => msg.content === results[0].content);
  return same ? history : { blocked: false, count: history.count };
}

function hasReadBlob(tools) {
  return Array.isArray(tools) && tools.some((tool) => /(^|__)read_blob$/.test(String(tool?.name || "")));
}

function trimBody(body, config) {
  const settings = config.settings || {};
  const compression = settings.passthroughCompression || "light";
  if (compression === "off") return { body, tokensStripped: 0 };
  const max = settings.singleToolMaxChars ?? 12000;
  const trimSettings = !hasReadBlob(body.tools) && max > 0 ? { ...settings, singleToolMaxChars: Math.max(max, NO_READ_BLOB_MAX_CHARS) } : settings;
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

function record(model, usage, tokensStripped) {
  const input = usage.input_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;
  const output = usage.output_tokens || 0;
  const name = redactLogText(model || "").slice(0, 200);
  recordSubscriptionTurn(loadState(), { mode: "claude-sub", model: name, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, tokensStripped });
  console.log(`[claude-sub] ${name} | in:${input + cacheRead + cacheWrite}(cached:${cacheRead}) out:${output} | trimmed:${tokensStripped} | $0.00`);
}

function sendError(res, status, type, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  const payload = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function forward(req, res, config, { route, payload, stream, onDone }) {
  const search = new URL(req.url || "/", "http://127.0.0.1").search;
  const apiPath = route === "messages" ? "/v1/messages" : route === "count_tokens" ? "/v1/messages/count_tokens" : "/v1/models";
  const url = new URL(`${upstreamOrigin(config)}${apiPath}${search}`);
  const headers = upstreamHeaders(req, stream);
  if (payload != null) headers["content-length"] = Buffer.byteLength(payload);

  return new Promise((resolve) => {
    if (res.destroyed) return resolve();
    let upstream;
    const fail = (err) => {
      sendError(res, 502, "api_error", `Could not reach Anthropic: ${redactLogText(err.code || err.message)}`);
      resolve();
    };
    try {
      upstream = (url.protocol === "https:" ? https : http).request(url, { method: req.method, headers });
    } catch (err) {
      return fail(err);
    }
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
      resolve();
    });
    upstream.setTimeout(config.runtime?.passthroughIdleMs || UPSTREAM_IDLE_MS, () => upstream.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    upstream.on("error", fail);
    upstream.on("response", (reply) => {
      const status = reply.statusCode || 502;
      const reader = onDone && status === 200 ? usageReader(reply.headers) : null;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (reader) onDone(reader.finish());
      };
      res.writeHead(status, responseHeaders(reply.headers));
      res.flushHeaders();
      reply.on("data", (chunk) => {
        reader?.push(chunk);
        if (!res.write(chunk)) {
          reply.pause();
          res.once("drain", () => reply.resume());
        }
      });
      reply.on("end", () => {
        done();
        res.end(resolve);
      });
      // A cut upstream stream must look cut to the client, not like a finished answer.
      reply.on("error", () => res.destroy());
      reply.on("close", () => {
        done();
        if (!reply.complete) res.destroy();
      });
    });
    upstream.end(payload ?? undefined);
  });
}

// `offload(parsed, target, onUnavailable)` runs the routed pipeline and calls onUnavailable
// instead of writing a failure, so the turn can still go to the subscription.
export async function handleClaudeSub(req, res, config, route, { readBody, finishTooLarge, offload }) {
  if (route === "models") return forward(req, res, config, { route });

  let raw;
  try {
    raw = await readBody(req, Math.max(config.runtime?.maxBodyBytes || 0, MIN_BODY_BYTES));
  } catch (err) {
    if (err.status === 413) return finishTooLarge(req, res);
    return sendError(res, err.status || 400, "invalid_request_error", "Could not read the request body");
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Forwarded as received so the client sees Anthropic's own error.
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || route !== "messages") {
    return forward(req, res, config, { route, payload: raw, stream: false });
  }

  const native = () => {
    const loop = confirmedLoop(parsed.messages, config.settings);
    if (loop.blocked) {
      recordLoopBlock(loadState());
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
    const trimmed = trimBody(parsed, config);
    return forward(req, res, config, {
      route,
      // An untrimmed request goes out exactly as it arrived.
      payload: trimmed.body === parsed ? raw : JSON.stringify(trimmed.body),
      stream: Boolean(parsed.stream),
      onDone: (usage) => record(parsed.model, usage, trimmed.tokensStripped),
    });
  };

  const target = offloadTarget(req, config);
  if (target && Array.isArray(parsed.messages) && parsed.messages.every((msg) => msg && typeof msg === "object")) {
    return offload(parsed, target, native);
  }
  return native();
}
