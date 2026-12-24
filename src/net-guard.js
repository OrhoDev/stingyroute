// Checks that decide whether a request really came from this machine.
import crypto from "node:crypto";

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
  if (colon !== -1 && raw.indexOf(":") === colon) {
    const rest = raw.slice(colon);
    if (!/^:\d+$/.test(rest)) return "";
    return raw.slice(0, colon);
  }
  if (raw.includes(":") && !/^[0-9a-f:.]+$/.test(raw)) return "";
  return raw;
}

export function hostIsLocal(hostHeader) {
  const host = parseHostHeader(hostHeader);
  if (!host) return false;
  const mapped = host.replace(/^::ffff:/, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || mapped === "127.0.0.1";
}

export function remoteIsLoopback(req) {
  const addr = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  return addr === "127.0.0.1" || addr === "::1" || addr === "localhost";
}

const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "cf-connecting-ip",
];

export function hasForwardingHeaders(req) {
  const headers = req.headers || {};
  return FORWARDING_HEADERS.some((name) => Object.prototype.hasOwnProperty.call(headers, name));
}

export function bindIsLoopback(host) {
  const value = String(host || "").trim().toLowerCase();
  return value === "127.0.0.1" || value === "localhost" || value === "::1" || value === "[::1]";
}

export function keysMatch(provided, expected) {
  const a = crypto.createHash("sha256").update(String(provided || "")).digest();
  const b = crypto.createHash("sha256").update(String(expected || "")).digest();
  return crypto.timingSafeEqual(a, b) && Boolean(expected) && Boolean(provided);
}

// Subscription credentials are only ever handled for a direct, local client.
export function isDirectLoopback(req, config) {
  return !config.runtime?.tunnel
    && bindIsLoopback(config.runtime?.host)
    && remoteIsLoopback(req)
    && hostIsLocal(req.headers?.host)
    && !hasForwardingHeaders(req);
}
