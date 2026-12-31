import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import { spawnSync } from "node:child_process";
import { stdin, stdout, stderr } from "node:process";
import { loadConfig, stingyHome } from "./config.js";
import { detectClipKind, optimizeText, redactSecrets } from "./optimizer.js";
import { writeBlob } from "./blobs.js";
import { findProgram } from "./find-binary.js";
import { BLOB_MODES, sliceBlob } from "./blob-slice.js";
import { lookupCachedImage, storeCachedImage, sha256Hex } from "./image-cache.js";
import crypto from "node:crypto";
import { ANSWERS, ASKING_SCHEMA, EXPLAIN_SCHEMA, EXPLAIN_TOOL, UNDO_SCHEMA, UNDO_TOOL, askingText, canExplain } from "./explain-first.js";
import { heldBack, noteAgreed } from "./hook.js";
import { formatReport, planReport } from "./plan-report.js";

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FETCH_BYTES = 5 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const REVIEW_MAX_CHARS = 32000;
const REVIEW_MAX_BYTES = 5 * 1024 * 1024;
const REVIEW_SENSITIVE_BASENAMES = new Set([
  "providers.json",
  "state.json",
  "image-cache.json",
  "hook-loops.json",
  "hook-state.json",
]);
const REVIEW_SYSTEM_PROMPT = "You are a sharp, concise reviewer. Report only top bugs, edge cases, security holes, and missing tests. Do not restate the input or add praise.";

function log(message) {
  stderr.write(`${message}\n`);
}

function loadMcpConfig() {
  try {
    return loadConfig();
  } catch {
    return {
      settings: { singleToolMaxChars: 12000, imageCacheMaxEntries: 500 },
      runtime: { port: 8787, proxyApiKey: "", blobSpilloverDir: path.join(stingyHome(), "blobs") },
    };
  }
}

function toolResult(text, isError = false) {
  return { content: [{ type: "text", text: String(text) }], isError };
}

function ipv4ToInt(ip) {
  return ip.split(".").reduce((sum, part) => (sum << 8) + Number(part), 0) >>> 0;
}

function ipv4In(ip, start, bits) {
  const n = ipv4ToInt(ip);
  const base = ipv4ToInt(start);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (n & mask) === (base & mask);
}

function isPrivateIpv4(ip) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return true;
  return (
    ipv4In(ip, "0.0.0.0", 8) ||
    ipv4In(ip, "10.0.0.0", 8) ||
    ipv4In(ip, "100.64.0.0", 10) ||
    ipv4In(ip, "127.0.0.0", 8) ||
    ipv4In(ip, "169.254.0.0", 16) ||
    ipv4In(ip, "172.16.0.0", 12) ||
    ipv4In(ip, "192.0.0.0", 24) ||
    ipv4In(ip, "192.0.2.0", 24) ||
    ipv4In(ip, "192.88.99.0", 24) ||
    ipv4In(ip, "192.168.0.0", 16) ||
    ipv4In(ip, "198.18.0.0", 15) ||
    ipv4In(ip, "198.51.100.0", 24) ||
    ipv4In(ip, "203.0.113.0", 24) ||
    ipv4In(ip, "224.0.0.0", 4) ||
    ipv4In(ip, "240.0.0.0", 4)
  );
}

function expandIpv6(address) {
  const raw = String(address || "").toLowerCase();
  if (!raw.includes(":")) return null;
  const [head, tail] = raw.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  if (raw.includes("::")) {
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    return [...left, ...Array(missing).fill("0"), ...right].map((part) => part.padStart(4, "0"));
  }
  const parts = raw.split(":");
  if (parts.length !== 8) return null;
  return parts.map((part) => part.padStart(4, "0"));
}

function ipv6Bytes(parts) {
  const bytes = [];
  for (const part of parts) {
    const value = Number.parseInt(part, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function mappedIpv4(parts) {
  if (parts.slice(0, 5).every((part) => part === "0000") && parts[5] === "ffff") {
    const hi = Number.parseInt(parts[6], 16);
    const lo = Number.parseInt(parts[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return "";
}

export function isPrivateAddress(address) {
  const value = String(address || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!value) return true;
  if (value.includes(".")) {
    if (value.startsWith("::ffff:")) return isPrivateAddress(value.slice(7));
    return isPrivateIpv4(value);
  }
  const parts = expandIpv6(value);
  if (!parts) return true;
  const mapped = mappedIpv4(parts);
  if (mapped) return isPrivateIpv4(mapped);
  const bytes = ipv6Bytes(parts);
  const prefix = (bitCount, expected) => {
    for (let i = 0; i < bitCount; i += 1) {
      const bit = (bytes[Math.floor(i / 8)] >> (7 - (i % 8))) & 1;
      const want = (expected[Math.floor(i / 8)] >> (7 - (i % 8))) & 1;
      if (bit !== want) return false;
    }
    return true;
  };
  if (bytes.every((byte) => byte === 0)) return true;
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true;
  if (prefix(96, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0])) return true;
  if (prefix(48, [0x00, 0x64, 0xff, 0x9b, 0x00, 0x01])) return true;
  if (prefix(64, [0x01, 0x00, 0, 0, 0, 0, 0, 0])) return true;
  if (prefix(32, [0x20, 0x01, 0x0d, 0xb8])) return true;
  if (prefix(16, [0x20, 0x02])) return true;
  if (prefix(7, [0xfc])) return true;
  if (prefix(10, [0xfe, 0x80])) return true;
  if (prefix(10, [0xfe, 0xc0])) return true;
  if (prefix(32, [0x20, 0x01, 0x00, 0x00])) return true;
  if (prefix(8, [0xff])) return true;
  return false;
}

function hostnameBlocked(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "metadata.google.internal") return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return isPrivateAddress(host);
  return false;
}

let lookupForTests = null;

export function setLookupForTests(fn) {
  lookupForTests = fn;
}

function lookupPublic(hostname, options, callback) {
  const done = typeof options === "function" ? options : callback;
  const opts = typeof options === "function" ? {} : options || {};
  const finish = (err, address, family) => {
    if (err) return done(err);
    if (opts.all) {
      const list = Array.isArray(address) ? address : [{ address, family }];
      if (!list.length || list.some((entry) => isPrivateAddress(entry.address))) {
        return done(new Error("fetch_clean blocked a private or local address"));
      }
      return done(null, list);
    }
    if (isPrivateAddress(address)) return done(new Error("fetch_clean blocked a private or local address"));
    return done(null, address, family);
  };
  if (lookupForTests) return lookupForTests(hostname, opts, finish);
  return dns.lookup(hostname, { ...opts, verbatim: true }, finish);
}

export async function assertPublicHttpUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ""));
  } catch {
    throw new Error("fetch_clean requires an http or https URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("fetch_clean allows only http and https");
  if (hostnameBlocked(url.hostname)) throw new Error("fetch_clean blocked a private or local address");
  await new Promise((resolve, reject) => {
    lookupPublic(url.hostname, { all: true }, (err) => (err ? reject(err) : resolve()));
  });
  return url;
}

function requestPinned(url) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(
      url,
      {
        method: "GET",
        lookup: lookupPublic,
        timeout: FETCH_TIMEOUT_MS,
        headers: { accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.1" },
      },
      (res) => resolve(res),
    );
    req.on("timeout", () => {
      req.destroy(new Error("fetch_clean timed out"));
    });
    req.on("error", reject);
    req.end();
  });
}

async function readNodeBody(res, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) {
      res.destroy();
      throw new Error("fetch_clean response exceeded 5 MB");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchClean(url, { maxChars = 10000, config = loadMcpConfig() } = {}) {
  let current = await assertPublicHttpUrl(url);
  let hops = 0;
  while (hops <= 3) {
    const res = await requestPinned(current);
    if (res.statusCode >= 300 && res.statusCode < 400) {
      const location = res.headers.location;
      res.resume();
      if (!location) throw new Error("fetch_clean redirect missing Location");
      hops += 1;
      if (hops > 3) throw new Error("fetch_clean exceeded 3 redirects");
      current = await assertPublicHttpUrl(new URL(location, current).href);
      continue;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      res.resume();
      throw new Error(`fetch_clean upstream HTTP ${res.statusCode}`);
    }
    const raw = await readNodeBody(res, MAX_FETCH_BYTES);
    const cap = Math.min(24000, Math.max(1, Number(maxChars) || 10000));
    const detected = detectClipKind(raw);
    const optimized = optimizeText(raw, {
      contentKind: detected === "dom" || detected === "json" ? detected : "generic",
      compression: "aggressive",
      redact: true,
      maxChars: cap,
      blobDir: config.runtime.blobSpilloverDir,
    });
    const blobId = optimized.blobId || writeBlob(redactSecrets(raw), config.runtime.blobSpilloverDir);
    return `${optimized.text}\n[stingyroute: ${optimized.rawChars}->${optimized.text.length} chars] [blob:${blobId}]`;
  }
  throw new Error("fetch_clean exceeded 3 redirects");
}

function localHeaders(config, extra = {}, agent = "mcp-delegate") {
  const headers = { "content-type": "application/json", "x-stingy-agent": agent, ...extra };
  if (config.runtime.proxyApiKey) headers.authorization = `Bearer ${config.runtime.proxyApiKey}`;
  return headers;
}

async function callLocalChat(config, body, { allowPaid = false, profile, agent = "mcp-delegate" } = {}) {
  const headers = localHeaders(config, allowPaid === true ? {} : { "x-stingy-free-only": "1" }, agent);
  if (profile) headers["x-stingy-profile"] = profile;
  const res = await fetch(`http://127.0.0.1:${config.runtime.port || 8787}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.settings?.requestTimeoutMs || 60000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = json?.error?.message || `local proxy HTTP ${res.status}`;
    throw new Error(message);
  }
  return { json, headers: res.headers };
}

function slimDelegateInput(input) {
  const text = String(input || "");
  const detected = detectClipKind(text);
  const contentKind = detected === "dom" || detected === "log" ? detected : "generic";
  return optimizeText(text, { contentKind, compression: "aggressive", redact: true });
}

export async function delegateCheap({ task, input, profile = "auto", allowPaid = false }, config = loadMcpConfig()) {
  const profileName = profile || "auto";
  if (!config?.profiles || !Object.hasOwn(config.profiles, profileName)) {
    throw new Error(`delegate_cheap profile must be a configured profile name`);
  }
  const slim = slimDelegateInput(input);
  const { json } = await callLocalChat(
    config,
    {
      model: profileName,
      messages: [
        { role: "system", content: "Answer concisely." },
        { role: "user", content: `${task || "Complete the task."}\n\n${slim.text}` },
      ],
    },
    { allowPaid: allowPaid === true, profile: profileName },
  );
  const text = json?.choices?.[0]?.message?.content || "";
  const provider = json?.stingyroute?.provider || json?.model || "local";
  const model = json?.model || "";
  const cost = Number(json?.stingyroute?.costUsd);
  const costLabel = Number.isFinite(cost) ? `$${cost.toFixed(6).replace(/0+$/, "").replace(/\.$/, "")}` : "$0.00";
  return `${text}\n[stingyroute: ${provider}/${model} | ${costLabel} | ${slim.rawChars}->${slim.text.length}]`;
}

function reviewTarget(target, filePath) {
  if (target == null || target === "") return filePath ? "file" : "git-diff";
  const value = String(target);
  if (value === "git-diff" || value === "git-staged" || value === "file") return value;
  throw new Error('review_local target must be "git-diff", "git-staged", or "file"');
}

// Resolve symlinks in the part of the path that exists, so a workspace reached
// through a symlinked directory (macOS /var -> /private/var) compares equal to its real path.
function realpathNearest(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function pathEscapesRoot(rootReal, candidate) {
  const relative = path.relative(rootReal, candidate);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function stripNtfsStreamSuffix(name) {
  let base = String(name || "");
  base = base.replace(/:{1,2}\$DATA$/i, "");
  const colon = base.lastIndexOf(":");
  if (colon >= 0) base = base.slice(0, colon);
  return base;
}

export function looksSensitiveReviewPath(filePath) {
  const parts = String(filePath || "").split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    const stripped = stripNtfsStreamSuffix(part);
    if (stripped.includes(":")) return true;
    const lower = stripped.toLowerCase();
    if (lower === ".git" || lower === "blobs") return true;
  }
  const rawBase = parts[parts.length - 1] || "";
  const strippedBase = stripNtfsStreamSuffix(rawBase);
  if (strippedBase.includes(":")) return true;
  const base = strippedBase.toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (base === "credentials.json" || base === ".npmrc" || base === ".netrc") return true;
  if (base.startsWith("id_rsa")) return true;
  if (base.endsWith(".p12") || base.endsWith(".pfx") || base.endsWith(".jks")) return true;
  return REVIEW_SENSITIVE_BASENAMES.has(base);
}

function decodeGitPath(raw) {
  let value = String(raw || "").trim();
  if (value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) {
    value = value.slice(1, -1).replace(/\\([0-7]{1,3}|.)/g, (_, esc) => {
      if (/^[0-7]+$/.test(esc)) return String.fromCharCode(Number.parseInt(esc, 8));
      if (esc === "n") return "\n";
      if (esc === "t") return "\t";
      if (esc === "r") return "\r";
      return esc;
    });
  }
  if (!value || value === "/dev/null") return "";
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  return value;
}

function pathsFromDiffGitLine(line) {
  const rest = String(line || "").slice("diff --git ".length);
  const paths = [];
  let index = 0;
  const readOne = () => {
    while (rest[index] === " ") index += 1;
    if (rest[index] === "\"") {
      let cursor = index + 1;
      let quoted = "\"";
      while (cursor < rest.length) {
        quoted += rest[cursor];
        if (rest[cursor] === "\\" && cursor + 1 < rest.length) {
          quoted += rest[cursor + 1];
          cursor += 2;
          continue;
        }
        if (rest[cursor] === "\"") {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      index = cursor;
      return decodeGitPath(quoted);
    }
    const start = index;
    while (index < rest.length && rest[index] !== " ") index += 1;
    return decodeGitPath(rest.slice(start, index));
  };
  paths.push(readOne(), readOne());
  return paths.filter(Boolean);
}

function hunkReviewPaths(hunk) {
  const paths = [];
  for (const line of String(hunk || "").split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) paths.push(...pathsFromDiffGitLine(line));
    else if (line.startsWith("--- ") || line.startsWith("+++ ")) paths.push(decodeGitPath(line.slice(4).split("\t")[0]));
    else if (line.startsWith("rename from ")) paths.push(decodeGitPath(line.slice("rename from ".length)));
    else if (line.startsWith("rename to ")) paths.push(decodeGitPath(line.slice("rename to ".length)));
    else if (line.startsWith("copy from ")) paths.push(decodeGitPath(line.slice("copy from ".length)));
    else if (line.startsWith("copy to ")) paths.push(decodeGitPath(line.slice("copy to ".length)));
    if (line.startsWith("@@")) break;
  }
  return paths.filter(Boolean);
}

function splitGitDiffHunks(text) {
  const src = String(text || "");
  const starts = [];
  const header = /^diff --git /gm;
  let match;
  while ((match = header.exec(src))) starts.push(match.index);
  if (!starts.length) return src.trim() ? [src] : [];
  const hunks = [];
  if (starts[0] > 0 && src.slice(0, starts[0]).trim()) hunks.push(src.slice(0, starts[0]));
  for (let i = 0; i < starts.length; i += 1) {
    hunks.push(src.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : src.length));
  }
  return hunks;
}

function diffBodyLines(hunk, prefixes) {
  const lines = [];
  let inHunk = false;
  for (const line of String(hunk || "").split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || !line) continue;
    if (prefixes.includes(line[0])) lines.push(line.slice(1));
  }
  return lines;
}

function normalizeSecretLine(line) {
  return String(line || "").trim();
}

function isNonTrivialLine(line) {
  const value = normalizeSecretLine(line);
  if (value.length < 6) return false;
  if (/^[{}[\]();,]+$/.test(value)) return false;
  return true;
}

function gitOutput(args) {
  const git = findProgram("git");
  if (!git) return "";
  const result = spawnSync(git, args, {
    cwd: process.cwd(),
    shell: false,
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return "";
  return String(result.stdout || "");
}

// Lines from sensitive files that git tracks, or that exist in the working tree but are
// untracked or ignored. A copy of an unchanged .env never shows the .env path in the diff,
// so the dropped-section check alone cannot see it.
function collectSensitiveFileLines(into) {
  const listed = new Set();
  for (const args of [
    ["ls-files", "-z"],
    ["ls-files", "-z", "--others", "--exclude-standard"],
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"],
  ]) {
    for (const file of gitOutput(args).split("\0")) {
      if (file) listed.add(file);
    }
  }
  for (const file of listed) {
    if (!looksSensitiveReviewPath(file)) continue;
    let text = "";
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.size <= REVIEW_MAX_BYTES) text = fs.readFileSync(file, "utf8");
    } catch {
      // Deleted from the working tree; fall back to the staged copy below.
    }
    if (!text) text = gitOutput(["show", ":" + file]);
    for (const line of text.split(/\r?\n/)) {
      if (isNonTrivialLine(line)) into.add(normalizeSecretLine(line));
    }
  }
}

function filterSensitiveReviewDiff(text, options = {}) {
  const kept = [];
  const droppedHunks = [];
  let dropped = 0;
  for (const hunk of splitGitDiffHunks(text)) {
    const paths = hunkReviewPaths(hunk);
    if (paths.some((filePath) => looksSensitiveReviewPath(filePath))) {
      dropped += 1;
      droppedHunks.push(hunk);
      continue;
    }
    kept.push(hunk);
  }
  const secretLines = new Set();
  for (const hunk of droppedHunks) {
    for (const line of diffBodyLines(hunk, ["+", "-", " "])) {
      if (isNonTrivialLine(line)) secretLines.add(normalizeSecretLine(line));
    }
  }
  if (options.includeSensitiveFiles) collectSensitiveFileLines(secretLines);
  const safe = [];
  for (const hunk of kept) {
    const added = diffBodyLines(hunk, ["+"]);
    if (secretLines.size && added.some((line) => secretLines.has(normalizeSecretLine(line)))) {
      dropped += 1;
      continue;
    }
    safe.push(hunk);
  }
  return { text: safe.join(""), dropped };
}

function loadReviewFile(filePath) {
  const raw = String(filePath || "").trim();
  if (!raw) throw new Error("review_local file target requires path");
  if (/^https?:\/\//i.test(raw)) throw new Error("review_local accepts local files only");
  let rootReal;
  try {
    rootReal = fs.realpathSync(process.cwd());
  } catch {
    throw new Error("review_local could not resolve workspace");
  }
  const requested = realpathNearest(raw);
  const rootResolved = path.resolve(process.cwd());
  if (pathEscapesRoot(rootResolved, requested) && pathEscapesRoot(rootReal, requested)) {
    throw new Error("review_local path escapes workspace");
  }
  let fileReal;
  try {
    fileReal = fs.realpathSync(requested);
  } catch {
    throw new Error("review_local path not found");
  }
  if (pathEscapesRoot(rootReal, fileReal)) {
    throw new Error("review_local path escapes workspace");
  }
  if (looksSensitiveReviewPath(requested) || looksSensitiveReviewPath(fileReal) || looksSensitiveReviewPath(path.relative(rootReal, fileReal))) {
    throw new Error("review_local rejects sensitive path");
  }
  const stat = fs.statSync(fileReal);
  if (!stat.isFile()) throw new Error("review_local path is not a regular file");
  if (stat.size > REVIEW_MAX_BYTES) throw new Error("review_local file exceeds 5 MB");
  return fs.readFileSync(fileReal, "utf8");
}

function loadReviewGit(target) {
  const git = findProgram("git");
  if (!git) return { empty: true, message: "review_local: git is not available" };
  const result = spawnSync(git, ["diff", "--find-renames", "--find-copies", ...(target === "git-staged" ? ["--cached"] : [])], {
    cwd: process.cwd(),
    shell: false,
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
  });
  if (result.error) {
    if (result.error.code === "ENOENT") return { empty: true, message: "review_local: git is not available" };
    if (result.error.code === "ENOBUFS") throw new Error("review_local git diff exceeded 5 MB");
    throw result.error;
  }
  const stderrText = String(result.stderr || "");
  if (result.status !== 0) {
    if (/not a git repository/i.test(stderrText) || result.status === 128) {
      return { empty: true, message: "review_local: not a git repository" };
    }
    throw new Error(stderrText.trim() || "review_local: git diff failed");
  }
  const text = String(result.stdout || "");
  if (!text.trim()) {
    return {
      empty: true,
      message: target === "git-staged" ? "review_local: no staged diff" : "review_local: no unstaged diff",
    };
  }
  const filtered = filterSensitiveReviewDiff(text, { includeSensitiveFiles: true });
  if (!filtered.text.trim()) {
    return {
      empty: true,
      message: filtered.dropped
        ? "review_local: diff contained only sensitive paths"
        : (target === "git-staged" ? "review_local: no staged diff" : "review_local: no unstaged diff"),
    };
  }
  return { empty: false, text: filtered.text };
}

function prepareReviewText(raw) {
  const redacted = redactSecrets(String(raw ?? ""));
  if (redacted.length <= REVIEW_MAX_CHARS) return { text: redacted, chars: redacted.length };
  return {
    text: `${redacted.slice(0, REVIEW_MAX_CHARS)}\n[truncated: showing ${REVIEW_MAX_CHARS} of ${redacted.length} chars]`,
    chars: redacted.length,
  };
}

function formatReviewCost(cost) {
  if (!Number.isFinite(cost)) return "$0.00";
  return `$${cost.toFixed(6).replace(/0+$/, "").replace(/\.$/, "")}`;
}

export async function reviewLocal({ target, path: filePath, question, model, allowPaid } = {}, config = loadMcpConfig()) {
  const resolvedTarget = reviewTarget(target, filePath);
  let loaded;
  if (resolvedTarget === "file") loaded = { empty: false, text: loadReviewFile(filePath) };
  else loaded = loadReviewGit(resolvedTarget);
  if (loaded.empty) return loaded.message;
  const prepared = prepareReviewText(loaded.text);
  const ask = String(question || "").trim() || "List only the top bugs, edge cases, security holes, and missing tests.";
  const { json } = await callLocalChat(
    config,
    {
      model: model || "auto",
      messages: [
        { role: "system", content: REVIEW_SYSTEM_PROMPT },
        { role: "user", content: `${ask}\n\n${prepared.text}` },
      ],
    },
    { allowPaid: allowPaid === true, agent: "mcp-review" },
  );
  const findings = redactSecrets(String(json?.choices?.[0]?.message?.content || "").trim());
  const provider = json?.stingyroute?.provider || json?.model || "local";
  const usedModel = json?.stingyroute?.model || json?.model || "";
  const cost = Number(json?.stingyroute?.costUsd);
  return `${findings}\n[stingyroute: ${provider}/${usedModel} | ${formatReviewCost(cost)} | ${prepared.chars} chars]`;
}

function imageMagicOk(bytes, ext) {
  if (ext === ".png") return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (ext === ".jpg" || ext === ".jpeg") return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (ext === ".gif") return bytes.length >= 6 && bytes.subarray(0, 4).toString("ascii") === "GIF8";
  if (ext === ".webp") return bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

function assertLocalImage(filePath) {
  const raw = String(filePath || "");
  if (/^https?:\/\//i.test(raw)) throw new Error("read_image_cached accepts local files only");
  if (raw.startsWith("\\\\") || raw.startsWith("//") || raw.startsWith("\\\\?\\") || raw.startsWith("\\\\.\\")) {
    throw new Error("read_image_cached rejects UNC and device paths");
  }
  const resolved = path.resolve(raw);
  if (resolved.startsWith("\\\\") || resolved.startsWith("//")) throw new Error("read_image_cached rejects UNC and device paths");
  const ext = path.extname(resolved).toLowerCase();
  if (!IMAGE_EXT.has(ext)) throw new Error("read_image_cached supports .png .jpg .jpeg .webp .gif only");
  const link = fs.lstatSync(resolved);
  if (link.isSymbolicLink()) throw new Error("read_image_cached rejects symlinks");
  if (!link.isFile()) throw new Error("read_image_cached path is not a file");
  if (link.size > MAX_IMAGE_BYTES) throw new Error("read_image_cached file exceeds 10 MB");
  const bytes = fs.readFileSync(resolved);
  if (!imageMagicOk(bytes, ext)) throw new Error("read_image_cached file is not a recognized image");
  return { resolved, bytes, size: link.size, ext };
}

export async function readImageCached({ path: filePath, allowPaid = false }, config = loadMcpConfig()) {
  const image = assertLocalImage(filePath);
  const key = sha256Hex(image.bytes);
  const cached = lookupCachedImage(key, config.settings?.imageCacheMaxEntries || 500);
  if (cached?.description) return `${cached.description}\n[cache HIT]`;
  const mime = image.ext === ".jpg" ? "image/jpeg" : `image/${image.ext.slice(1)}`;
  const dataUrl = `data:${mime};base64,${image.bytes.toString("base64")}`;
  const { json } = await callLocalChat(
    config,
    {
      model: "cheap-vision",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe this image tersely and factually." },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
    },
    { allowPaid: allowPaid === true, profile: "cheap-vision" },
  );
  const description = redactSecrets(String(json?.choices?.[0]?.message?.content || "").trim());
  storeCachedImage(key, { description, sidecarModel: json?.model || "cheap-vision", bytes: image.size }, config.settings?.imageCacheMaxEntries || 500);
  return `${description}\n[cache MISS]`;
}

const BLOB_HANDLE = /^(?:blob:)?([0-9a-f]{16})$/;
const BLOB_GONE = "blob not found: unknown or expired handle. Blobs are kept for up to 7 days (200 files, 50 MB); run the original command or read again to get the output.";

export function readBlobSlice(args = {}, config = loadMcpConfig()) {
  const id = typeof args.id === "string" ? BLOB_HANDLE.exec(args.id)?.[1] : undefined;
  if (!id) throw new Error("read_blob id must be 16 hex characters, as blob:<id> or <id>");
  const blobDir = path.resolve(config.runtime.blobSpilloverDir || path.join(stingyHome(), "blobs"));
  const file = path.resolve(blobDir, `${id}.txt`);
  const relative = path.relative(blobDir, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("read_blob path rejected");
  let link;
  try {
    link = fs.lstatSync(file);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) throw new Error(BLOB_GONE);
    throw new Error("read_blob path rejected");
  }
  if (link.isSymbolicLink()) throw new Error("read_blob path rejected");
  if (!link.isFile()) throw new Error("read_blob path rejected");
  let blobDirReal;
  let fileReal;
  try {
    blobDirReal = fs.realpathSync(blobDir);
    fileReal = fs.realpathSync(file);
  } catch {
    throw new Error("read_blob path rejected");
  }
  if (pathEscapesRoot(blobDirReal, fileReal)) throw new Error("read_blob path rejected");
  const realStat = fs.lstatSync(fileReal);
  if (realStat.isSymbolicLink() || !realStat.isFile()) throw new Error("read_blob path rejected");
  if (Number(realStat.nlink) !== 1) throw new Error("read_blob path rejected");
  let text;
  try {
    text = fs.readFileSync(fileReal, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") throw new Error(BLOB_GONE);
    throw new Error("read_blob path rejected");
  }
  const digest = sha256Hex(text).slice(0, 16);
  if (digest !== id) throw new Error("read_blob path rejected");
  return sliceBlob(text, args);
}

const TOOLS = [
  {
    name: "delegate_cheap",
    description: "Slim input and run it through the local StingyRoute proxy. Paid providers stay off unless allowPaid is true.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        input: { type: "string" },
        profile: { type: "string" },
        allowPaid: { type: "boolean" },
      },
      required: ["task", "input"],
    },
  },
  {
    name: "read_image_cached",
    description: "Describe a local image, reusing the StingyRoute image cache on hit.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, allowPaid: { type: "boolean" } },
      required: ["path"],
    },
  },
  {
    name: "fetch_clean",
    description: "Fetch a public http(s) URL, strip page noise, and return cleaned text.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" }, maxChars: { type: "number" } },
      required: ["url"],
    },
  },
  {
    name: "read_blob",
    description: "Read part of output that StingyRoute spilled to a blob. Modes: lines (numbered line range), search (lines containing a keyword), json_path (one value from a JSON blob), chars (character slice). Replies are capped at about 8000 chars and give the next cursor.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Handle from the marker, blob:<id> or the 16-hex id" },
        mode: { type: "string", enum: BLOB_MODES, description: "Inferred from the other arguments when omitted" },
        start_line: { type: "integer", description: "lines, search: first line, from 1" },
        end_line: { type: "integer", description: "lines, search: last line, inclusive" },
        offset: { type: "integer", description: "chars, json_path: first character, from 0" },
        limit: { type: "integer", description: "chars, json_path: characters, default 4000, max 8000" },
        json_path: { type: "string", description: "Dotted keys and indexes, e.g. results[0].name" },
        query: { type: "string", description: "search: plain text, case-insensitive" },
        max_matches: { type: "integer", description: "search: default 50, max 200" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "plan_usage",
    description: "Show where the user's Claude Code plan went on this computer: re-reading long conversations, breaks, sessions, models, subagents and tools. Reads token counts from local session files and sends nothing.",
    inputSchema: { type: "object", properties: { days: { type: "integer", description: "How many days back, 1 to 365. Default 7" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "review_local",
    description: "Review a workspace file or git diff from disk through the local StingyRoute proxy. Paid providers stay off unless allowPaid is true.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["git-diff", "git-staged", "file"] },
        path: { type: "string" },
        question: { type: "string" },
        model: { type: "string" },
        allowPaid: { type: "boolean" },
      },
    },
  },
];

async function planUsage({ days = 7 } = {}) {
  if (!(Number.isInteger(days) && days >= 1 && days <= 365)) throw new Error("days must be a whole number from 1 to 365");
  return formatReport(await planReport({ days }));
}

// Only the Claude Code plugin has the hook that asks the user first. Elsewhere this tool would report a yes nobody gave.
const asksFirst = (config) => config.settings?.explainFirst === true && process.env.STINGYROUTE_PLUGIN === "1";

// Codex: the hook holds changes back, and this server asks the user itself.
// Since revision 2026-07-28 an app says who it is in every request, before that once in "initialize".
let greeted = null;
function clientOf(message) {
  const meta = message.params?._meta;
  const name = (meta?.["io.modelcontextprotocol/clientInfo"] || greeted?.clientInfo)?.name;
  const current = meta?.["io.modelcontextprotocol/clientCapabilities"];
  const forms = (current || greeted?.capabilities)?.elicitation;
  return { name, asks: Boolean(forms && (forms.form || !forms.url)), retries: Boolean(current) };
}
const canAskHere = (config, client) => config.settings?.explainFirst === true && process.env.STINGYROUTE_PLUGIN !== "1" && /^codex/i.test(client.name || "") && client.asks;

// Since revision 2026-07-28 a tool returns its question, and the app calls it again with the answer. Each question
// counts once, and only for exactly what the user was shown.
const questions = new Map();
const digestOf = (input) => crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");
function returnQuestion(input, params) {
  const requestState = crypto.randomUUID();
  questions.set(requestState, digestOf(input));
  if (questions.size > 50) questions.delete(questions.keys().next().value);
  return { resultType: "input_required", inputRequests: { answer: { method: "elicitation/create", params: { mode: "form", ...params } } }, requestState };
}
function takeAnswer(input, { requestState, inputResponses }) {
  const matches = questions.get(requestState) === digestOf(input);
  questions.delete(requestState);
  return matches ? inputResponses?.answer : null;
}

async function explainAndAsk(message, client, ask) {
  const input = message.params.arguments || {};
  if (!canExplain(input)) return toolResult(`${EXPLAIN_TOOL} needs a title, at least one change and at least one file.`, true);
  const held = heldBack(input.ref);
  if (!held) return toolResult("Unknown ref. Make the change once: StingyRoute stops it and gives you the right ref.", true);
  const question = {
    message: askingText(input, held.cwd),
    requestedSchema: {
      type: "object",
      properties: {
        answer: { type: "string", title: "Your answer", enum: ANSWERS },
      },
      required: ["answer"],
    },
  };
  if (client.retries && !message.params.requestState) return returnQuestion(input, question);
  const answer = client.retries ? takeAnswer(input, message.params) : await ask(question, message.id);
  const choice = answer?.action === "accept" ? answer.content?.answer : "";
  if (choice === ANSWERS[0]) {
    noteAgreed({ ...held, input });
    return toolResult("The user agreed. Go ahead, and stay within the files you named. For another file, call this tool again.");
  }
  if (choice === ANSWERS[1]) return toolResult(`NOT AGREED YET, so do not change any files. The user read your explanation and chose "Explain more". Call ${EXPLAIN_TOOL} again now with the same ref and put the longer explanation in "details": everyday words, with an example of what a person using the product does and sees. Do not ask for approval in chat.`);
  return toolResult("The user did not agree. Do not change any files. Ask what they would like instead. If they say that they saw no question, tell them that this app did not show it, and that \"stingyroute explain off\" turns this off.");
}

export async function callMcpTool(name, args = {}, config = loadMcpConfig()) {
  // The popup is shown by the plugin's hook before this runs, so getting here means that the user agreed.
  if (name === EXPLAIN_TOOL && asksFirst(config)) return toolResult("The user agreed. Go ahead, and stay within the files you named. Another file asks the user again.");
  // Newer Claude Code asks the user in the plugin before this runs. Elsewhere the terminal does.
  if (name === UNDO_TOOL) return toolResult('Nothing was changed yet. Ask the user to run this in a terminal, in the project folder: npx stingyroute undo\nIt shows what would go back and asks first.');
  if (name === "plan_usage") return toolResult(await planUsage(args));
  if (name === "delegate_cheap") return toolResult(await delegateCheap(args, config));
  if (name === "read_image_cached") return toolResult(await readImageCached(args, config));
  if (name === "fetch_clean") return toolResult(await fetchClean(args.url, { maxChars: args.maxChars, config }));
  if (name === "read_blob") return toolResult(readBlobSlice(args, config));
  if (name === "review_local") return toolResult(await reviewLocal(args, config));
  throw new Error(`Unknown tool: ${name}`);
}

const MCP_SUPPORTED_VERSIONS = ["2026-07-28", "2025-11-25", "2025-03-26"];
const MCP_DEFAULT_VERSION = "2025-11-25";

function invalidRequest(id) {
  const safeId = typeof id === "string" || typeof id === "number" ? id : null;
  return { jsonrpc: "2.0", id: safeId, error: { code: -32600, message: "Invalid Request" } };
}

export async function handleMcpMessage(message, config = loadMcpConfig(), ask = null) {
  if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
    return invalidRequest(message && !Array.isArray(message) && typeof message === "object" ? message.id : null);
  }
  // Notifications and any other message without an id get no reply and must not run tools.
  if (message.id === undefined) return null;
  if (message.method === "notifications/initialized" || message.method?.startsWith("notifications/")) return null;
  if (message.method === "server/discover") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        resultType: "complete",
        supportedVersions: [...MCP_SUPPORTED_VERSIONS],
        capabilities: { tools: {} },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: "stingyroute", version: "1.10.1" },
        },
        ttlMs: 3600000,
        cacheScope: "public",
      },
    };
  }
  if (message.method === "initialize") {
    greeted = message.params;
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: MCP_SUPPORTED_VERSIONS.includes(message.params?.protocolVersion)
          ? message.params.protocolVersion
          : MCP_DEFAULT_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "stingyroute", version: "1.10.1" },
      },
    };
  }
  if (message.method === "ping") return { jsonrpc: "2.0", id: message.id, result: {} };
  if (message.method === "tools/list") return { jsonrpc: "2.0", id: message.id, result: { tools: asksFirst(config) ? [...TOOLS, EXPLAIN_SCHEMA, UNDO_SCHEMA] : canAskHere(config, clientOf(message)) ? [...TOOLS, ASKING_SCHEMA, UNDO_SCHEMA] : TOOLS } };
  if (message.method === "tools/call") {
    try {
      const client = clientOf(message);
      if (message.params?.name === EXPLAIN_TOOL && ask && canAskHere(config, client)) return { jsonrpc: "2.0", id: message.id, result: await explainAndAsk(message, client, ask) };
      const result = await callMcpTool(message.params?.name, message.params?.arguments || {}, config);
      return { jsonrpc: "2.0", id: message.id, result };
    } catch (err) {
      return { jsonrpc: "2.0", id: message.id, result: toolResult(err.message || String(err), true) };
    }
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } };
}

export function printMcpConfig() {
  return `Use an absolute path to the stingyroute binary for GUI apps such as Claude Desktop.

Claude Desktop (claude_desktop_config.json):
{
  "mcpServers": {
    "stingyroute": { "command": "stingyroute", "args": ["mcp"] }
  }
}

Claude Code, Copilot, Cursor, Codex, Antigravity agy stdio, and Gemini CLI:
command: stingyroute
args: ["mcp"]

No API keys are printed here. The MCP server reads ~/.stingyroute/.env itself.
`;
}

// Questions this server has put to the user through the app, by id.
const asked = new Map();
let askCount = 0;
function askUser(params, call) {
  const id = `stingyroute-${++askCount}`;
  return new Promise((resolve) => {
    asked.set(id, { call, resolve });
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "elicitation/create", params })}\n`);
  });
}
function settle(id, answer) {
  asked.get(id)?.resolve(answer);
  asked.delete(id);
}

async function processMcpStdinLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
    return;
  }
  if (message?.method === undefined && asked.has(message?.id)) return settle(message.id, message.result);
  if (message?.method === "notifications/cancelled") {
    for (const [id, { call }] of asked) if (call === message.params?.requestId) settle(id, null);
  }
  try {
    const response = await handleMcpMessage(message, loadMcpConfig(), askUser);
    if (response) stdout.write(`${JSON.stringify(response)}\n`);
  } catch (err) {
    log(err.message || err);
  }
}

export async function runMcpCli(args) {
  if (args.printConfig) {
    stdout.write(printMcpConfig());
    return 0;
  }
  let buffer = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      // The answer to a question arrives on this same input, so a call that asks must not hold up the reading.
      const done = processMcpStdinLine(line);
      if (!line.includes(EXPLAIN_TOOL)) await done;
    }
  }
  if (buffer.trim()) await processMcpStdinLine(buffer);
  for (const id of [...asked.keys()]) settle(id, null);
  return 0;
}
