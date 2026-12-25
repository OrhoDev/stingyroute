// Plumbing shared by the two subscription passthroughs. Each one picks its own first-party upstream.
import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";
import { checkHistoryLoop } from "./loop-guard.js";

// Long thinking turns can be silent for minutes before the first byte of a non-streamed reply.
const UPSTREAM_IDLE_MS = 10 * 60 * 1000;
const MAX_USAGE_BUFFER = 8 * 1024 * 1024;

// Both providers accept requests well past the routed API default.
export const MIN_BODY_BYTES = 32 * 1024 * 1024;
export const NO_READ_BLOB_MAX_CHARS = 48000;

// Headers that belong to this hop or to StingyRoute. Everything else reaches the upstream unchanged.
const LOCAL_REQUEST_HEADERS = new Set([
  "host", "connection", "keep-alive", "content-length", "transfer-encoding", "te", "trailer", "upgrade", "expect",
  "proxy-authorization", "proxy-connection", "accept-encoding", "cookie", "origin", "referer",
  "x-api-key", "x-inference-authorization",
]);

export function clientHeaders(req) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (LOCAL_REQUEST_HEADERS.has(name) || name.startsWith("x-stingy-") || name.startsWith("sec-")) continue;
    headers[name] = value;
  }
  // Plain bytes, so usage can be read and streamed events are not held back by compression.
  headers["accept-encoding"] = "identity";
  return headers;
}

// A test seam, set in code only. It may point at this machine and nowhere else.
export function loopbackOrigin(override) {
  if (!override) return "";
  const url = new URL(override);
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" ? url.origin : "";
}

// Reads token counts from a copy of the response. It never changes what the client receives.
// `pick(payload)` returns the usage objects found in one SSE event or JSON body.
function usageReader(headers, stream, pick) {
  const usage = {};
  const sse = stream || /text\/event-stream/i.test(headers["content-type"] || "");
  const encoded = headers["content-encoding"] && headers["content-encoding"] !== "identity";
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const merge = (payload) => {
    for (const next of pick(payload)) {
      if (next && typeof next === "object") Object.assign(usage, next);
    }
  };
  const readLine = (line) => {
    if (!line.startsWith("data:") || !line.includes('"usage"')) return;
    try {
      merge(JSON.parse(line.slice(5)));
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
          merge(JSON.parse(buffer));
        } catch {
          // Not JSON, or too large to keep.
        }
      }
      return usage;
    },
  };
}

// Sends one request upstream and relays status, headers and bytes as they arrive.
export function relay(req, res, config, { url, headers, payload, stream, responseHeaders, pickUsage, onDone, onUnreachable }) {
  if (payload != null) headers["content-length"] = Buffer.byteLength(payload);

  return new Promise((resolve) => {
    if (res.destroyed) return resolve();
    let upstream;
    const fail = (err) => {
      onUnreachable(err);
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
      const reader = onDone && status === 200 ? usageReader(reply.headers, stream, pickUsage) : null;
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

// `view` is OpenAI-shaped history, for inspection only. Blocking replaces the model's reply, so require
// identical results as well as identical calls. A repeated command whose output keeps changing is
// progress, such as polling a build.
export function confirmedViewLoop(view, settings) {
  const history = checkHistoryLoop(view, settings);
  if (!history.blocked) return history;
  const results = view.filter((msg) => msg.role === "tool").slice(-history.count);
  const same = results.length === history.count && results.every((msg) => msg.content === results[0].content);
  return same ? history : { blocked: false, count: history.count };
}
