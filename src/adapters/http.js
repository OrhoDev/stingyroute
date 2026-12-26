import http from "node:http";
import https from "node:https";
import { noteUpstreamRequest } from "../mcp-bloat.js";

export function splitSseBlocks(text) {
  return String(text || "").split(/\r?\n\r?\n/);
}

export function joinUrl(base, suffix) {
  const left = String(base || "").replace(/\/+$/, "");
  const right = String(suffix || "").replace(/^\/+/, "");
  return `${left}/${right}`;
}

// Includes regional hosts such as eu.api.openai.com.
export function isOpenAIUrl(url) {
  try {
    const host = new URL(String(url || "")).hostname;
    return host === "api.openai.com" || host.endsWith(".api.openai.com");
  } catch {
    return false;
  }
}

export function isOpenRouterUrl(url) {
  try {
    const host = new URL(String(url || "")).hostname;
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

// A failed read carries the status and partial body, so callers know a reply had started.
export function readStream(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", (err) => {
      err.upstreamStatus = res.statusCode;
      err.partialText = Buffer.concat(chunks).toString("utf8");
      reject(err);
    });
  });
}

export function requestUpstream({ url, method = "POST", headers = {}, body, timeoutMs = 60000, signal }) {
  noteUpstreamRequest(body);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("upstream aborted"), { code: "ABORT_ERR", notSent: true }));
      return;
    }
    const parsed = new URL(url);
    const lib = parsed.protocol === "https:" ? https : http;
    const payload = body == null ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          ...headers,
          ...(payload ? { "content-length": String(payload.length) } : {}),
        },
      },
      (res) => resolve({ res, req }),
    );
    const onAbort = () => {
      req.destroy(Object.assign(new Error("upstream aborted"), { code: "ABORT_ERR" }));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error("upstream timeout"), { code: "ETIMEDOUT" }));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

export function parseRetryAfter(header, now = Date.now()) {
  if (!header) return null;
  const trimmed = String(header).trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return null;
  return Math.max(0, Math.ceil((when - now) / 1000));
}

export function looksLikeDailyQuota(text) {
  return /per day|daily|tpd|rpd|tokens_per_day|requests_per_day/i.test(String(text || ""));
}

export function isCapabilityRejection(status, text) {
  if (status !== 400) return false;
  return /vision|image|tool|schema|body.?size|too large|max.?body|unsupported/i.test(String(text || ""));
}

export function isFailoverStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}
