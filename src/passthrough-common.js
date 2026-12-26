// Plumbing shared by the two subscription passthroughs. Each one picks its own first-party upstream.
import http from "node:http";
import https from "node:https";
import { StringDecoder } from "node:string_decoder";
import { checkCompactionLivelock, checkHistoryLoop } from "./loop-guard.js";
import { loadState, recordCompactionGuard } from "./state.js";
import { apiKeysFor } from "./config.js";
import { observeLedger } from "./ledger.js";
import { keysMatch } from "./net-guard.js";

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
    if (LOCAL_REQUEST_HEADERS.has(name) || /^x-stingy(route)?-/.test(name) || name.startsWith("sec-")) continue;
    headers[name] = value;
  }
  // Plain bytes, so usage can be read and streamed events are not held back by compression.
  headers["accept-encoding"] = "identity";
  return headers;
}

// Keys that belong to StingyRoute or to another provider, which a first-party subscription host must never see.
// A leftover PROXY_API_KEY from an earlier install is recognized by its generated shape.
const OTHER_KEY_SHAPE = /^(sr_[0-9a-f]{32}$|sk-(?!ant-)|sk-ant-api|gsk_|AIza|xai-|vaaya_sk_|gh[pousr]_|github_pat_|AKIA)/;

export function isOtherKey(token, config) {
  return OTHER_KEY_SHAPE.test(token)
    || keysMatch(token, config.runtime?.proxyApiKey)
    || (config.providers || []).some((provider) => apiKeysFor(provider).some((key) => keysMatch(token, key)));
}

// A test seam, set in code only. It may point at this machine and nowhere else.
export function loopbackOrigin(override) {
  if (!override) return "";
  const url = new URL(override);
  return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]" ? url.origin : "";
}

// Stream events that carry part of the reply.
const OUTPUT_EVENT = /"(delta|content_block|item|choices)"/;

// Reads token counts from a copy of the response. It never changes what the client receives.
// `pick(payload)` returns the usage objects found in one SSE event or JSON body.
function usageReader(headers, stream, pick, inspect, observe) {
  const usage = {};
  let found = false;
  const sse = stream || /text\/event-stream/i.test(headers["content-type"] || "");
  const encoded = headers["content-encoding"] && headers["content-encoding"] !== "identity";
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  const merge = (payload) => {
    try {
      observe?.(payload);
    } catch {
      // Telemetry about an odd shape must never touch the relay.
    }
    if (inspect?.(payload)) found = true;
    for (const next of pick(payload)) {
      if (!next || typeof next !== "object") continue;
      // Anthropic's message_delta may send null for counts it already gave in message_start.
      for (const [name, value] of Object.entries(next)) if (value != null) usage[name] = value;
    }
  };
  const readLine = (line) => {
    if (!line.startsWith("data:")) return;
    if (!(line.includes('"usage"') || line.includes('"usageMetadata"') ||(inspect && line.includes('"safeguard_results"')) || (observe && OUTPUT_EVENT.test(line)))) return;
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
    get found() {
      return found;
    },
  };
}

// Rewrites only the strings that differ between `before` and `after` and keeps every other byte of `text`.
// Serializing the whole body again would round large integers and reorder numeric keys in earlier turns.
// Returns null when the text cannot be followed safely.
export function spliceJson(text, before, after, { addKeys = false } = {}) {
  const edits = [];
  let pos = 0;
  const fail = () => {
    throw new Error("unexpected JSON");
  };
  const space = () => {
    while (pos < text.length && " \t\r\n".includes(text[pos])) pos += 1;
  };
  const expect = (char) => {
    space();
    if (text[pos] !== char) fail();
    pos += 1;
  };
  const skipString = () => {
    for (let at = pos; ;) {
      at = text.indexOf('"', at + 1);
      if (at === -1) fail();
      let slashes = 0;
      while (text[at - 1 - slashes] === "\\") slashes += 1;
      if (slashes % 2 === 0) {
        pos = at + 1;
        return;
      }
    }
  };
  const skipValue = () => {
    space();
    if (text[pos] === '"') return skipString();
    let depth = 0;
    while (pos < text.length) {
      const char = text[pos];
      if (char === '"') {
        skipString();
        continue;
      }
      if (char === "{" || char === "[") depth += 1;
      else if (char === "}" || char === "]") {
        if (depth === 0) return;
        depth -= 1;
        if (depth === 0) {
          pos += 1;
          return;
        }
      } else if (char === "," && depth === 0) return;
      pos += 1;
    }
  };
  const walk = (from, to) => {
    if (from === to) return skipValue();
    space();
    // A block that became another kind of block, such as an image replaced by text, is written whole.
    if (from?.type !== to?.type && typeof from?.type === "string" && typeof to?.type === "string") {
      const start = pos;
      skipValue();
      edits.push([start, pos, JSON.stringify(to)]);
      return;
    }
    if (typeof from === "string" && typeof to === "string") {
      const start = pos;
      if (text[pos] !== '"') fail();
      skipString();
      edits.push([start, pos, JSON.stringify(to)]);
      return;
    }
    if (Array.isArray(from) && Array.isArray(to) && from.length === to.length && from.length) {
      expect("[");
      from.forEach((item, index) => {
        if (index) expect(",");
        walk(item, to[index]);
      });
      return expect("]");
    }
    if (!from || !to || typeof from !== "object" || typeof to !== "object" || Array.isArray(from) || Array.isArray(to)) fail();
    const seen = new Set();
    expect("{");
    for (;;) {
      space();
      if (text[pos] !== '"') fail();
      const start = pos;
      skipString();
      const key = JSON.parse(text.slice(start, pos));
      // JSON.parse keeps the last duplicate, so the parsed value would not match this position.
      if (seen.has(key) || !Object.hasOwn(from, key) || !Object.hasOwn(to, key)) fail();
      seen.add(key);
      expect(":");
      walk(from[key], to[key]);
      space();
      if (text[pos] !== ",") break;
      pos += 1;
    }
    // With addKeys, keys only the new version has go in just before the closing brace.
    const added = addKeys ? Object.keys(to).filter((key) => !Object.hasOwn(from, key)) : [];
    if (seen.size + added.length !== Object.keys(to).length) fail();
    space();
    if (added.length) edits.push([pos, pos, added.map((key) => `,${JSON.stringify(key)}:${JSON.stringify(to[key])}`).join("")]);
    expect("}");
  };
  try {
    walk(before, after);
  } catch {
    return null;
  }
  const parts = [];
  let last = 0;
  for (const [start, end, value] of edits) {
    parts.push(text.slice(last, start), value);
    last = end;
  }
  parts.push(text.slice(last));
  return parts.join("");
}

// The bytes to send for a parsed body and its trimmed version. An untrimmed request goes out exactly as it arrived.
export function trimmedPayload(raw, parsed, trimmed) {
  if (trimmed.body === parsed) return { payload: raw, tokensStripped: 0 };
  const payload = spliceJson(raw.toString("utf8"), parsed, trimmed.body);
  return payload == null ? { payload: raw, tokensStripped: 0 } : { payload, tokensStripped: trimmed.tokensStripped };
}

// Sends one request upstream and relays status, headers and bytes as they arrive.
export function relay(req, res, config, { url, headers, payload, stream, responseHeaders, pickUsage, inspect, observe, onDone, onStatus, onUnreachable, takeOver }) {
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
      onStatus?.(status);
      // The caller may drop this reply and try another provider. Nothing has reached the client yet.
      if (takeOver?.(status, reply.headers)) {
        reply.resume();
        return resolve();
      }
      const reader = onDone && status === 200 ? usageReader(reply.headers, stream, pickUsage, inspect, observe) : null;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (!reader) return;
        const usage = reader.finish();
        onDone(usage, reader.found);
      };
      res.writeHead(status, responseHeaders(reply.headers));
      res.flushHeaders();
      reply.on("data", (chunk) => {
        // The client gets the bytes first. Reading them for telemetry comes after.
        if (!res.write(chunk)) {
          reply.pause();
          res.once("drain", () => reply.resume());
        }
        reader?.push(chunk);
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

// The ledger is a helper: a history it cannot read must never fail the turn.
export function observeSessionLedger(view, config, meta) {
  try {
    return observeLedger(view, { ...meta, coldAfterMs: config.settings?.sessionLedgerColdAfterMs });
  } catch {
    return null;
  }
}

// Runs the compaction livelock guard on one request and records what it saw.
export function observeCompaction(view, config, meta) {
  const verdict = checkCompactionLivelock(view, config.settings, meta);
  recordCompactionGuard(loadState(), verdict);
  if (verdict.detected) {
    console.log(`[compaction-guard] repeated re-read after compaction (${verdict.count}x)${verdict.blocked ? " | short-circuited" : ""}`);
  }
  return verdict;
}
