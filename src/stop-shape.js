// How a budget or loop stop is worded for each runtime, so it is not retried. Claude Code, Codex, OpenCode and
// unknown clients keep StingyRoute's 429 with `x-should-retry: false`. No stop is ever a 529.
import { runtimeIdentity } from "./runtimes.js";

// Cline and OpenClaw retry every 429 and ignore x-should-retry. 402 reads as a billing error, which they do not retry.
// Freefall retries every 429 too. browser-use retries a 429 up to 10 more times unless the SDK or header says not to.
const PAYMENT_REQUIRED = new Set(["cline", "openclaw", "openhands", "freefall", "browser-use"]);

/**
 * { status, payload } for a client that needs its own shape, or null for the default. `dialect` is "anthropic",
 * "openai" or "gemini". The native Gemini route always answers in Google's shape.
 */
export function shapeStop(headers, stop, dialect) {
  const client = runtimeIdentity(headers || {})?.client || "";
  const paid = PAYMENT_REQUIRED.has(client);
  if (dialect === "gemini" || client === "gemini-cli") {
    // Gemini CLI ignores x-should-retry, and treats a 429 with "limit: 0" as final.
    const status = paid ? 402 : 429;
    const message = `${stop.message} (limit: 0)`;
    return { status, payload: { error: { code: status, message, status: paid ? "FAILED_PRECONDITION" : "RESOURCE_EXHAUSTED" } } };
  }
  if (!paid) return null;
  const payload = dialect === "anthropic"
    ? { type: "error", error: { type: "billing_error", message: stop.message } }
    : { error: { type: "insufficient_quota", code: `stingyroute_${stop.kind}`, message: stop.message } };
  return { status: 402, payload };
}

export function writeStop(res, { status, payload }) {
  if (res.destroyed || res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
    "x-should-retry": "false",
  });
  res.end(body);
}
