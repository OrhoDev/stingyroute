import path from "node:path";
import crypto from "node:crypto";
import { redactSecrets } from "./redact.js";
import { touchStaticPrefix, markStaticPrefixEnabled } from "./state.js";
import { applyVisionOffload, IMAGE_TOKEN_ESTIMATE } from "./image-cache.js";
import { shouldRunMemorySweep, sweepWorkingMemory } from "./memory-sweep.js";
import { writeBlob } from "./blobs.js";
import { isFileReadCall } from "./loop-guard.js";
import {
  applySchemaDiet,
  buildPrefixAnatomy,
  dedupeSystemText,
  deepCleanDom,
  filterToolsForProfile,
  looksLikeBotChallenge,
  jsonRawHasUnsafeInteger,
  jsonUnsafeToRewrite,
  packJsonTables,
  pruneToolsDynamically,
  sliceText,
  trimOlderNarration,
} from "./prefix-diet.js";

const VOLATILE_LINE = /^(Current time:|Current date:|Local time:|Timestamp:|Session ID:|Request ID:)/;
// Reasoning output starts a reply. Tags mentioned later, for example in code, are left alone.
const LEADING_THINK_BLOCK = /^\s*<think>[\s\S]*?<\/think>\s*/i;
export { redactSecrets };

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function assignOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function copyWalk(value, walk) {
  if (Array.isArray(value)) return value.map(walk);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value)) assignOwn(out, key, walk(value[key]));
  return out;
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) assignOwn(out, key, sortKeysDeep(value[key]));
  return out;
}

export function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

const DATA_IMAGE_URL = /^data:image\/[a-z0-9+.-]+(?:;[^;,]*)*;base64,/i;
const isImageMime = (mime) => /^image\//i.test(String(mime || ""));

// The size of a request as text. Base64 image bytes are not text, so each inline image counts as a fixed amount.
export function estimateTokensFromBody(body) {
  let images = 0;
  const placeholder = () => {
    images += 1;
    return "[image]";
  };
  const text = JSON.stringify(body, (key, value) => {
    if (typeof value === "string") return DATA_IMAGE_URL.test(value) ? placeholder() : value;
    if (!value || typeof value !== "object") return value;
    // Anthropic `source`, then Gemini `inlineData`.
    const inline = value.type === "base64" ? isImageMime(value.media_type) : (key === "inlineData" || key === "inline_data") && isImageMime(value.mimeType || value.mime_type);
    return inline && typeof value.data === "string" ? { ...value, data: placeholder() } : value;
  });
  return estimateTokensFromText(text) + images * IMAGE_TOKEN_ESTIMATE;
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.text) return part.text;
      return "";
    })
    .join("\n");
}

function mapTextContent(content, fn) {
  if (typeof content === "string") return fn(content);
  if (content && typeof content === "object" && !Array.isArray(content) && typeof content.text === "string") {
    return { ...content, text: fn(content.text) };
  }
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (typeof part === "string") return fn(part);
    if (part && typeof part === "object" && typeof part.text === "string") {
      return { ...part, text: fn(part.text) };
    }
    return part;
  });
}

function redactDeep(value) {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return copyWalk(value, redactDeep);
  }
  return value;
}

function redactToolInputs(content) {
  if (!Array.isArray(content)) return content;
  return content.map((part) => (part && typeof part === "object" && part.type === "tool_use" && part.input !== undefined ? { ...part, input: redactDeep(part.input) } : part));
}

function replaceToolText(content, text) {
  if (typeof content === "string" || content == null) return text;
  if (!Array.isArray(content)) return text;
  const kept = content.filter((part) => !(typeof part === "string" || (part && typeof part === "object" && typeof part.text === "string")));
  return [{ type: "text", text }, ...kept];
}

function transformToolParts(content, fn) {
  if (typeof content === "string" || content == null) return fn(content == null ? "" : content);
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (typeof part === "string") return fn(part);
    if (part && typeof part === "object" && typeof part.text === "string") return { ...part, text: fn(part.text) };
    return part;
  });
}

export function compareToolNames(a, b) {
  const an = a?.function?.name || a?.name || "";
  const bn = b?.function?.name || b?.name || "";
  return an.localeCompare(bn);
}

export function alignTools(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools
    .map((tool) => {
      const copy = cloneJson(tool);
      if (copy?.function?.parameters) copy.function.parameters = sortKeysDeep(copy.function.parameters);
      if (copy?.parameters) copy.parameters = sortKeysDeep(copy.parameters);
      return copy;
    })
    .sort(compareToolNames);
}

function extractVolatile(text) {
  const kept = [];
  const moved = [];
  for (const line of String(text).split("\n")) {
    if (VOLATILE_LINE.test(line.trim())) moved.push(line);
    else kept.push(line);
  }
  return { kept: kept.join("\n"), moved };
}

function appendRuntime(message, lines) {
  if (!lines.length) return message;
  const block = `[Runtime Context]\n${lines.join("\n")}`;
  if (typeof message.content === "string" || message.content == null) {
    const base = message.content || "";
    return { ...message, content: base ? `${base}\n\n${block}` : block };
  }
  if (Array.isArray(message.content)) {
    return { ...message, content: [...message.content, { type: "text", text: block }] };
  }
  return message;
}

export function relocateVolatileSystem(messages, settings = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const moved = [];
  const next = messages.map((msg) => {
    if (msg?.role !== "system" && msg?.role !== "developer") return msg;
    if (typeof msg.content === "string") {
      const { kept, moved: found } = extractVolatile(msg.content);
      moved.push(...found);
      return { ...msg, content: kept };
    }
    if (Array.isArray(msg.content)) {
      const content = msg.content.map((part) => {
        if (part && typeof part.text === "string") {
          const { kept, moved: found } = extractVolatile(part.text);
          moved.push(...found);
          return { ...part, text: kept };
        }
        return part;
      });
      return { ...msg, content };
    }
    return msg;
  });
  if (!moved.length) return next;
  const last = next[next.length - 1];
  if (last?.role === "user") {
    next[next.length - 1] = appendRuntime(last, moved);
    return next;
  }
  if (last?.role === "tool") {
    if (settings.safeTrailingRuntimeNote) {
      next.push({ role: "user", content: `[Runtime Context]\n${moved.join("\n")}` });
      return next;
    }
    return messages;
  }
  if (last) next[next.length - 1] = appendRuntime(last, moved);
  return next;
}

function minifyJsonIfPossible(text) {
  const trimmed = String(text).trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return text;
  if (jsonRawHasUnsafeInteger(trimmed)) return text;
  try {
    const parsed = JSON.parse(trimmed);
    if (jsonUnsafeToRewrite(trimmed, parsed)) return text;
    if (parsed && typeof parsed === "object") return JSON.stringify(parsed);
  } catch {
    return text;
  }
  return text;
}

function countMatches(text, pattern) {
  return (String(text).match(pattern) || []).length;
}

function slimAggressive(text) {
  let out = String(text);
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  out = out.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "");
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[image-data-removed]");
  // The lookbehind lets each run of spaces be tried once, so hostile pages stay linear.
  out = out.replace(/(?<=[^ \t\n])[ \t]+$/gm, "");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = deepCleanDom(out);
  return minifyJsonIfPossible(out);
}

function measureCuts(before, after) {
  const domBefore =
    countMatches(before, /<script\b[^>]*>[\s\S]*?<\/script>/gi) +
    countMatches(before, /<style\b[^>]*>[\s\S]*?<\/style>/gi) +
    countMatches(before, /<svg\b[^>]*>[\s\S]*?<\/svg>/gi) +
    countMatches(before, /<!--[\s\S]*?-->/g);
  const domAfter =
    countMatches(after, /<script\b[^>]*>[\s\S]*?<\/script>/gi) +
    countMatches(after, /<style\b[^>]*>[\s\S]*?<\/style>/gi) +
    countMatches(after, /<svg\b[^>]*>[\s\S]*?<\/svg>/gi) +
    countMatches(after, /<!--[\s\S]*?-->/g);
  const base64Before = countMatches(before, /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g);
  const base64After = countMatches(after, /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g);
  return {
    dom: Math.max(0, domBefore - domAfter),
    base64: Math.max(0, base64Before - base64After),
  };
}

function spillBlob(raw, blobDir, writeBlobs = true) {
  if (writeBlobs === false) return "sizing";
  return writeBlob(raw, blobDir);
}

// Whole words only, after splitting camelCase and separators, so profile/credit/overwrite/different are not file tools.
const FILE_TOOL = /\b(?:file|grep|glob|edit|write|patch|diff|read|cat|view)\b/i;
const LOG_TOOL = /^(bash|shell|terminal|powershell|cmd|test)$/i;
// Whole words only, after splitting camelCase and separators, so random_pick is not a web tool.
const WEB_TOOL = /\b(?:browser|web|fetch|scrape|crawl|page|snapshot|dom|html|navigate)\b/i;

function toolNameWords(name) {
  return String(name || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-.:/]+/g, " ");
}

function isFullHtmlDocument(text) {
  const trimmed = String(text || "").trim();
  return /^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed);
}

function toolNameForMessage(messages, index) {
  const msg = messages[index];
  if (msg?.name) return String(msg.name);
  const id = msg?.tool_call_id;
  if (!id || !Array.isArray(messages)) return "";
  for (let i = index - 1; i >= 0; i -= 1) {
    const calls = messages[i]?.tool_calls;
    if (!Array.isArray(calls)) continue;
    const hit = calls.find((call) => call?.id === id);
    if (hit) return String(hit.function?.name || hit.name || "");
  }
  return "";
}

export function protectedToolIndexes(messages, keep) {
  const toolIndexes = [];
  let lastCall = -1;
  (messages || []).forEach((msg, index) => {
    if (msg?.role === "tool") toolIndexes.push(index);
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) lastCall = index;
  });
  const keepCount = Math.max(0, Number(keep) || 0);
  const protectedSet = new Set(keepCount > 0 ? toolIndexes.slice(-keepCount) : []);
  if (lastCall >= 0) {
    for (const index of toolIndexes) if (index > lastCall) protectedSet.add(index);
  }
  return protectedSet;
}

export function classifyContentKind(toolName) {
  const name = String(toolName || "").trim();
  if (!name) return "generic";
  if (FILE_TOOL.test(toolNameWords(name))) return "file";
  if (LOG_TOOL.test(name) || /bash|shell|terminal/i.test(name)) return "log";
  if (WEB_TOOL.test(toolNameWords(name))) return "dom";
  return "generic";
}

function toolCompressionKind(name) {
  const kind = classifyContentKind(name);
  if (kind === "dom") return "web";
  if (kind === "file") return "file";
  return "other";
}

function compressToolText(text, compression, kind) {
  if (compression === "off" || kind === "file") return text;
  if (kind !== "web" && kind !== "dom") return text;
  if (compression === "light") return minifyJsonIfPossible(text);
  return slimAggressive(text);
}

function looksLikeHtmlSource(text) {
  const scripts = String(text || "").match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  return scripts.some((block) => /\n/.test(block) && /\b(function|const|let|var|import|export)\b/.test(block));
}

export function detectClipKind(text) {
  const value = String(text || "");
  const trimmed = value.trim();
  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) {
    // A fetched page is cleaned as DOM. An HTML source file keeps its scripts.
    return looksLikeHtmlSource(trimmed) ? "file" : "dom";
  }
  if (looksLikeJson(trimmed)) return "json";
  const lines = value.split(/\r?\n/).filter((line) => line.trim());
  const logLines = lines.filter((line) => ISO_TS.test(line) || CLOCK_TS.test(line) || /^(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\b/.test(line));
  if (lines.length >= 3 && logLines.length >= Math.ceil(lines.length * 0.6)) return "log";
  return "file";
}

export function optimizeText(text, options = {}) {
  const original = String(text ?? "");
  const contentKind = options.contentKind === "auto" ? detectClipKind(original) : options.contentKind || "generic";
  const compression = options.compression || "aggressive";
  let next = original;
  let redacted = false;
  if (options.redact !== false) {
    const cleaned = redactSecrets(next);
    redacted = cleaned !== next;
    next = cleaned;
  }
  // Blobs are readable later through read_blob, so they must not keep what redaction removed.
  const blobText = options.redact !== false ? redactSecrets(original) : original;
  if (contentKind === "file" || compression === "off") {
    // File and code pastes stay intact aside from optional redaction.
  } else if (contentKind === "json") {
    next = minifyJsonIfPossible(next);
    next = packJsonTables(next).text;
  } else if (contentKind === "dom") {
    if (looksLikeBotChallenge(next)) {
      const blobId = options.blobDir && options.writeBlobs !== false ? writeBlob(blobText, options.blobDir) : null;
      next = blobId ? `[Blocked by bot challenge/CAPTCHA; retry or skip; blob:${blobId}]` : "[Blocked by bot challenge/CAPTCHA; retry or skip]";
    } else {
      next = compression === "light" ? minifyJsonIfPossible(next) : slimAggressive(next);
      next = stripLogNoise(next, compression).text;
      next = packJsonTables(next).text;
    }
  } else {
    next = stripLogNoise(next, compression).text;
  }
  const maxChars = Number(options.maxChars || options.singleToolMaxChars || 0);
  let blobId = null;
  if (maxChars > 0 && next.length > maxChars) {
    const blobDir = options.blobDir;
    blobId = blobDir ? writeBlob(blobText, blobDir) : null;
    const marker = blobId
      ? `\n[truncated; blob:${blobId}; use read_blob to inspect]`
      : "\n[truncated]";
    next = `${sliceText(next, maxChars)}${marker}`;
  }
  return {
    text: next,
    contentKind,
    redacted,
    blobId,
    rawChars: original.length,
    savedChars: Math.max(0, original.length - next.length),
  };
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const ISO_TS = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+/;
const CLOCK_TS = /^\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/;
const DEDUP_MIN_CHARS = 400;
const DEDUP_MAX_GAP = 16;
export function sha256Hex12(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 12);
}

function looksLikeJson(text) {
  const trimmed = String(text).trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return Boolean(parsed && typeof parsed === "object");
  } catch {
    return false;
  }
}

function looksLikeDiff(text) {
  return /^(diff --git |@@ |\+\+\+ |--- )/m.test(String(text));
}

export function stripAnsi(text) {
  return String(text).replace(ANSI_RE, "");
}

export function collapseProgressBars(text) {
  return String(text)
    .split("\n")
    .map((line) => {
      if (line.endsWith("\r") || !line.includes("\r")) return line;
      const parts = line.split("\r");
      return parts[parts.length - 1];
    })
    .join("\n");
}

const LOG_LEVEL = /^(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE)\b/;

function logFoldKey(line) {
  const text = String(line);
  const withoutTs = text.replace(ISO_TS, "").replace(CLOCK_TS, "");
  const timestamped = withoutTs !== text;
  if (!timestamped && !LOG_LEVEL.test(text)) return null;
  return withoutTs;
}

export function collapseRepeatedLines(text) {
  const lines = String(text).split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const key = logFoldKey(lines[i]);
    let j = i + 1;
    if (key != null && key !== "") {
      while (j < lines.length && logFoldKey(lines[j]) === key) j += 1;
    }
    const run = j - i;
    if (key != null && key !== "" && run >= 3) {
      out.push(lines[i]);
      out.push(`(...repeated ${run} times)`);
    } else {
      for (let k = i; k < j; k += 1) out.push(lines[k]);
    }
    i = j;
  }
  return out.join("\n");
}

export function stripLogNoise(text, compression) {
  if (compression === "off") return { text, savedTokens: 0 };
  const original = String(text);
  let next = collapseProgressBars(stripAnsi(original));
  if (!looksLikeJson(next) && !looksLikeDiff(next)) next = collapseRepeatedLines(next);
  return { text: next, savedTokens: Math.max(0, estimateTokensFromText(original) - estimateTokensFromText(next)) };
}

function isStubbedContent(content) {
  const text = contentToText(content);
  return /\[truncated(?:\]|; blob:|; full raw output saved:| older tool output;)|blob:[0-9a-f]+|\[Unchanged from earlier turn|\[Same image as earlier turn/.test(text);
}

function imagePayload(part) {
  if (!part || typeof part !== "object") return "";
  if (typeof part.image_url === "string") return part.image_url;
  if (part.image_url?.url) return part.image_url.url;
  if (typeof part.image === "string") return part.image;
  if (part.source?.data && part.source?.type === "base64") {
    return `data:${part.source.media_type || "image/png"};base64,${part.source.data}`;
  }
  return "";
}

function hasCacheMark(item) {
  if (!item || typeof item !== "object") return false;
  if (item.cache_control || item.prompt_cache_breakpoint) return true;
  // Blocks can nest, for example text blocks inside an Anthropic tool_result.
  return [item.content, item.output].some((parts) => Array.isArray(parts) && parts.some(hasCacheMark));
}

export function findLastCacheBreakpointIndex(messages) {
  if (!Array.isArray(messages)) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (hasCacheMark(messages[i])) return i;
  }
  return -1;
}

export function hasExplicitCaching(body, provider) {
  return Boolean(
    body?.cache_control ||
      body?.prompt_cache_options ||
      body?.prompt_cache_key ||
      findLastCacheBreakpointIndex(body?.messages) >= 0 ||
      provider?.explicitCacheControl === true ||
      provider?.cacheSafe === true,
  );
}

function hasCallerCacheMarks(body) {
  return Boolean(body?.cache_control) || findLastCacheBreakpointIndex(body?.messages) >= 0 || (Array.isArray(body?.tools) && body.tools.some(hasCacheMark));
}

export function isCacheSafe(body, provider, settings, runtime = {}) {
  // Subscription passthrough sets runtime.cacheSafe, and no setting can turn that off.
  if (runtime.cacheSafe === true) return true;
  const mode = settings?.cacheSafeMode || "auto";
  if (mode === "off") return false;
  if (mode === "always") return true;
  // Free tiers are bound by token limits, not price, so they keep compacting unless marked cacheSafe.
  if (provider?.isFree === true) return provider.cacheSafe === true;
  return hasExplicitCaching(body, provider);
}

export function dedupTailMessages(messages, precomputed = {}) {
  const stats = { tailDedupTextTokens: 0, tailDedupImagesCount: 0, referenced: new Set() };
  if (!Array.isArray(messages)) return { messages, ...stats };
  const next = messages.map((msg) => ({ ...msg, content: Array.isArray(msg.content) ? msg.content.map((part) => (part && typeof part === "object" ? { ...part } : part)) : msg.content }));
  const seenText = new Map();
  const seenImage = new Map();
  const textHashes = precomputed.textHashes || {};
  // Messages up to this index are already cached upstream and are never rewritten.
  const protectedEnd = precomputed.protectedPrefixEnd ?? -1;

  for (let index = 0; index < next.length; index += 1) {
    const msg = next[index];
    if (msg?.role === "tool") {
      const currentText = contentToText(msg.content);
      const cleaned = precomputed.cleanedText?.[index] ?? currentText;
      if (cleaned.length >= DEDUP_MIN_CHARS) {
        const hash = textHashes[index] || sha256Hex12(cleaned);
        const prior = seenText.get(hash);
        const currentStubbed = isStubbedContent(msg.content);
        if (
          index > protectedEnd &&
          prior &&
          index - prior.index <= DEDUP_MAX_GAP &&
          !prior.stubbed &&
          !isStubbedContent(next[prior.index].content)
        ) {
          const replacement = `[Unchanged from earlier turn #${prior.index}; sha256:${hash}]`;
          stats.tailDedupTextTokens += Math.max(0, estimateTokensFromText(cleaned) - estimateTokensFromText(replacement));
          next[index] = { ...msg, content: replaceToolText(msg.content, replacement) };
          stats.referenced.add(prior.index);
        } else if (!prior) {
          seenText.set(hash, { index, stubbed: currentStubbed });
        }
      }
    }

    const parts = Array.isArray(next[index].content) ? next[index].content : [];
    for (let p = 0; p < parts.length; p += 1) {
      // Only structured image parts are deduplicated. Image data inside text can be
      // code, CSS, or fixtures, and rewriting it would change what the user sent.
      const source = imagePayload(parts[p]);
      if (!source) continue;
      const hash = sha256Hex12(source);
      const prior = seenImage.get(hash);
      if (index > protectedEnd && prior && index - prior.index <= DEDUP_MAX_GAP && !prior.stubbed && !isStubbedContent(next[prior.index].content)) {
        const replacement = `[Same image as earlier turn #${prior.index}, unchanged; sha256:${hash}]`;
        if (Array.isArray(next[index].content)) next[index].content[p] = { type: "text", text: replacement };
        else next[index] = { ...next[index], content: replacement };
        stats.tailDedupImagesCount += 1;
      } else if (!prior) {
        seenImage.set(hash, { index, stubbed: isStubbedContent(next[index].content) });
      }
    }
  }
  return { messages: next, tailDedupTextTokens: stats.tailDedupTextTokens, tailDedupImagesCount: stats.tailDedupImagesCount, referenced: stats.referenced };
}

function systemText(messages) {
  return (messages || [])
    .filter((msg) => msg?.role === "system" || msg?.role === "developer")
    .map((msg) => contentToText(msg.content))
    .join("\n");
}

export function staticPrefixHash(body) {
  return sha256Hex12(JSON.stringify({ tools: body?.tools || [], system: systemText(body?.messages) }));
}

export function staticPrefixTokens(body) {
  return estimateTokensFromText(JSON.stringify({ tools: body?.tools || [], system: systemText(body?.messages) }));
}

export function decideCacheControl(provider, body, now = Date.now()) {
  if (!provider?.explicitCacheControl) return { attach: false, reason: "", hash: "", prefixTokens: 0 };
  const prefixTokens = staticPrefixTokens(body);
  const minCacheTokens = provider.minCacheTokens ?? 1024;
  const hash = staticPrefixHash(body);
  if (prefixTokens < minCacheTokens) return { attach: false, reason: "below_min_cache", hash, prefixTokens };
  const entry = touchStaticPrefix(hash, now);
  if (entry.enabled) return { attach: true, reason: "", hash, prefixTokens };
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (entry.count >= 2 || messages.length >= 4) {
    markStaticPrefixEnabled(hash);
    return { attach: true, reason: "", hash, prefixTokens };
  }
  return { attach: false, reason: "one_shot_skip_cache", hash, prefixTokens };
}

function stripThinking(messages) {
  return messages.map((msg) => {
    if (msg?.role !== "assistant") return msg;
    const next = { ...msg };
    delete next.reasoning_content;
    if (typeof next.content === "string") next.content = next.content.replace(LEADING_THINK_BLOCK, "");
    else if (Array.isArray(next.content)) {
      next.content = next.content.map((part) =>
        part && typeof part.text === "string" ? { ...part, text: part.text.replace(LEADING_THINK_BLOCK, "") } : part,
      );
    }
    return next;
  });
}

function asContentBlocks(content) {
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? { type: "text", text: part } : { ...part }));
  return [{ type: "text", text: content == null ? "" : String(content) }];
}

function hasCacheableContent(msg) {
  if (!msg) return false;
  if (msg.role === "tool") return contentToText(msg.content).length > 0 || (Array.isArray(msg.content) && msg.content.length > 0);
  if (typeof msg.content === "string") return msg.content.length > 0;
  if (Array.isArray(msg.content)) return msg.content.some((part) => part && (part.text || part.image_url || part.type === "image_url"));
  return false;
}

function attachCacheControl(messages) {
  const next = messages.map((msg) => ({ ...msg }));
  const mark = (idx) => {
    if (idx < 0) return;
    const blocks = asContentBlocks(next[idx].content).filter((block) => block.type !== "text" || block.text);
    if (!blocks.length) return;
    blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
    next[idx] = { ...next[idx], content: blocks };
  };
  const systemIdx = next.findIndex((m) => m.role === "system" || m.role === "developer");
  if (systemIdx >= 0) mark(systemIdx);
  if (next.length >= 2) {
    let idx = next.length - 2;
    while (idx >= 0 && !hasCacheableContent(next[idx])) idx -= 1;
    if (idx !== systemIdx) mark(idx);
  }
  return next;
}

function stripCacheControl(value) {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "cache_control") continue;
    assignOwn(out, key, stripCacheControl(child));
  }
  return out;
}

function promptTokenEstimate(body) {
  return estimateTokensFromBody({ messages: body.messages, tools: body.tools, system: body.system });
}

export const OUTPUT_STYLE_LINES = {
  terse: "Be terse. No pleasantries, narration, or recaps. Keep code, tool arguments, paths, URLs, and facts exact.",
  caveman: "Reply in compressed caveman style: drop filler words and articles, short fragments only. Keep code, JSON, tool calls, commands, paths, and facts exact.",
  "minimal-code": "Prefer minimal changes: reuse existing helpers, stdlib, and native APIs before adding abstractions or dependencies. Never drop validation, error handling, or security.",
};

export function resolveOutputStyle(profile) {
  const value = profile?.outputStyle || "off";
  return OUTPUT_STYLE_LINES[value] ? value : "off";
}

function requestContainsLine(messages, line) {
  return messages.some((msg) => contentToText(msg?.content).split("\n").includes(line) || contentToText(msg?.content) === line);
}

function appendStyleLine(content, line) {
  if (typeof content === "string" || content == null) {
    const base = content || "";
    return base ? `${base}\n${line}` : line;
  }
  if (Array.isArray(content)) return [...content, { type: "text", text: line }];
  return content;
}

export function applyOutputStyle(messages, profile) {
  if (!Array.isArray(messages)) return messages;
  const line = OUTPUT_STYLE_LINES[resolveOutputStyle(profile)];
  if (!line) return messages;
  if (requestContainsLine(messages, line)) return messages;
  const index = messages.findIndex((msg) => msg?.role === "system" || msg?.role === "developer");
  if (index === -1) return [{ role: "system", content: line }, ...messages];
  const next = messages.map((msg) => ({ ...msg }));
  next[index] = { ...next[index], content: appendStyleLine(next[index].content, line) };
  return next;
}

export function applyLeadTransforms(input, provider, settings, profile, runtime = {}) {
  const body = cloneJson(input);
  const cuts = { secrets: 0 };
  const cacheSafe = isCacheSafe(input, provider, settings, runtime);
  const styleAllowed = !cacheSafe || (profile?.forceOutputStyle === true && !hasCallerCacheMarks(input));
  if (styleAllowed && Array.isArray(body.messages)) body.messages = applyOutputStyle(body.messages, profile);
  if (!cacheSafe) {
    if (Array.isArray(body.tools)) body.tools = alignTools(body.tools);
    if (Array.isArray(body.messages)) body.messages = relocateVolatileSystem(body.messages, settings);
  }

  const redact = Boolean(settings.redactSecretsOnFreeTiers && provider?.mayLogOrTrain && provider?.isFree);
  if (redact && typeof body.system === "string") {
    const cleaned = redactSecrets(body.system);
    cuts.secrets += Math.max(0, countMatches(cleaned, /\[REDACTED_SECRET\]/g) - countMatches(body.system, /\[REDACTED_SECRET\]/g));
    body.system = cleaned;
  }
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) => {
      if (!redact) return msg;
      const snapshot = (m) => JSON.stringify([m.content ?? null, m.tool_calls ?? null, m.function_call ?? null, m.reasoning ?? null, m.reasoning_content ?? null]);
      const before = snapshot(msg);
      // Tool-call arguments carry the same secrets as message text, in every shape clients use.
      const content = redactToolInputs(mapTextContent(msg.content, redactSecrets));
      const next = { ...msg, content };
      for (const field of ["reasoning", "reasoning_content"]) {
        if (typeof msg[field] === "string") next[field] = redactSecrets(msg[field]);
      }
      if (Array.isArray(msg.tool_calls)) {
        next.tool_calls = msg.tool_calls.map((call) => {
          if (typeof call?.function?.arguments === "string") {
            return { ...call, function: { ...call.function, arguments: redactSecrets(call.function.arguments) } };
          }
          if (call?.function?.arguments && typeof call.function.arguments === "object") {
            return { ...call, function: { ...call.function, arguments: redactDeep(call.function.arguments) } };
          }
          if (typeof call?.arguments === "string") return { ...call, arguments: redactSecrets(call.arguments) };
          if (call?.arguments && typeof call.arguments === "object") return { ...call, arguments: redactDeep(call.arguments) };
          return call;
        });
      }
      if (typeof msg.function_call?.arguments === "string") {
        next.function_call = { ...msg.function_call, arguments: redactSecrets(msg.function_call.arguments) };
      } else if (msg.function_call?.arguments && typeof msg.function_call.arguments === "object") {
        next.function_call = { ...msg.function_call, arguments: redactDeep(msg.function_call.arguments) };
      }
      const after = snapshot(next);
      cuts.secrets += Math.max(0, countMatches(after, /\[REDACTED_SECRET\]/g) - countMatches(before, /\[REDACTED_SECRET\]/g));
      return next;
    });
  }
  return { body, secrets: cuts.secrets };
}

export function optimizeRequest(input, provider, settings, profile, runtime = {}) {
  const compression = profile?.compression || "aggressive";
  const blobDir = runtime.blobSpilloverDir || path.join(process.cwd(), "blobs");
  const rawTokens = promptTokenEstimate(input);
  const cacheSafe = isCacheSafe(input, provider, settings, runtime);
  const lead = runtime.leadApplied ? { body: cloneJson(input), secrets: runtime.leadSecrets || 0 } : applyLeadTransforms(input, provider, settings, profile, runtime);
  const body = lead.body;
  const protectedPrefixEnd = cacheSafe ? findLastCacheBreakpointIndex(body.messages) : -1;
  const cuts = {
    dom: 0,
    base64: 0,
    secrets: lead.secrets || 0,
    logNoiseStrippedTokens: 0,
    tailDedupTextTokens: 0,
    tailDedupImagesCount: 0,
    imageCacheHits: 0,
    imageCacheMisses: 0,
    imageTokensSavedEst: 0,
    memorySupersededCount: 0,
    memoryErrorsCollapsedCount: 0,
    memorySweepTokensSaved: 0,
    schemaTokensSaved: 0,
    toolsPrunedCount: 0,
    toolsPrunedTokens: 0,
    domDeepCleanedTokens: 0,
    botChallengesCollapsed: 0,
    jsonTablePackedTokens: 0,
    systemDedupTokens: 0,
    narrationTrimmedTokens: 0,
  };
  const cleanedText = {};
  const textHashes = {};

  // Dropping thinking breaks a cached prefix, so only strip it where nothing is cached or it cannot be sent.
  const keepsThinking = provider?.preserveThinking ?? Boolean(provider?.explicitCacheControl || provider?.dialect === "anthropic");
  const dropThinking = !cacheSafe && !keepsThinking;
  if (dropThinking && Array.isArray(body.messages)) body.messages = stripThinking(body.messages);

  if (!cacheSafe && Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) => {
      if (msg?.role !== "system" && msg?.role !== "developer") return msg;
      if (typeof msg.content !== "string") return msg;
      const deduped = dedupeSystemText(msg.content);
      cuts.systemDedupTokens += deduped.saved;
      return deduped.text === msg.content ? msg : { ...msg, content: deduped.text };
    });
  }

  const originalTools = Array.isArray(body.tools) ? body.tools : null;
  let dynamicPrunedNames = [];
  if (!cacheSafe && Array.isArray(body.tools)) {
    const diet = applySchemaDiet(body.tools, profile, settings);
    body.tools = diet.tools;
    cuts.schemaTokensSaved += diet.saved;
    const locked = filterToolsForProfile(body.tools, profile, body.messages);
    body.tools = locked.tools;
    cuts.toolsPrunedCount += locked.pruned;
    cuts.toolsPrunedTokens += locked.prunedTokens;
    if (runtime.skipDynamicPrune !== true) {
      const beforeDynamic = body.tools.map((tool) => tool?.function?.name || tool?.name || "");
      const dynamic = pruneToolsDynamically(body.tools, profile, provider, body.messages);
      const kept = new Set(dynamic.tools.map((tool) => tool?.function?.name || tool?.name || ""));
      dynamicPrunedNames = beforeDynamic.filter((name) => name && !kept.has(name));
      body.tools = dynamic.tools;
      cuts.toolsPrunedCount += dynamic.pruned;
      cuts.toolsPrunedTokens += dynamic.prunedTokens;
    }
  }

  const redactBlobs = Boolean(settings.redactSecretsOnFreeTiers && provider?.mayLogOrTrain && provider?.isFree);
  const blobSafe = (text) => (redactBlobs ? redactSecrets(text) : text);

  if (Array.isArray(body.messages) && compression !== "off") {
    body.messages = body.messages.map((msg, index) => {
      if (msg.role !== "tool" || index <= protectedPrefixEnd) return msg;
      const named = toolCompressionKind(toolNameForMessage(body.messages, index));
      const original = contentToText(msg.content);
      // Web cleanup strips scripts and attributes, so only full HTML documents get it.
      const kind = named === "web" && !isFullHtmlDocument(original) ? "other" : named;
      if (kind === "file") {
        cleanedText[index] = original;
        if (original.length >= DEDUP_MIN_CHARS) textHashes[index] = sha256Hex12(original);
        return msg;
      }
      const cleanPiece = (piece) => {
        let next = compressToolText(piece, compression, kind);
        if (compression === "aggressive" && kind === "web") {
          const measured = measureCuts(piece, next);
          cuts.dom += measured.dom;
          cuts.base64 += measured.base64;
        }
        const noise = stripLogNoise(next, compression);
        cuts.logNoiseStrippedTokens += noise.savedTokens;
        next = noise.text;
        if ((kind === "web" || kind === "dom") && compression === "aggressive") {
          const beforeDom = next;
          if (looksLikeBotChallenge(piece)) {
            cuts.botChallengesCollapsed += 1;
            const id = runtime.writeBlobs === false ? null : writeBlob(blobSafe(piece), blobDir);
            next = id ? `[Blocked by bot challenge/CAPTCHA; retry or skip; blob:${id}]` : "[Blocked by bot challenge/CAPTCHA; retry or skip]";
          } else {
            next = deepCleanDom(next);
            cuts.domDeepCleanedTokens += Math.max(0, estimateTokensFromText(beforeDom) - estimateTokensFromText(next));
          }
        }
        if (kind === "web" || kind === "dom") {
          const packed = packJsonTables(next);
          cuts.jsonTablePackedTokens += packed.saved;
          return packed.text;
        }
        return next;
      };
      const content = transformToolParts(msg.content, cleanPiece);
      const text = contentToText(content);
      cleanedText[index] = text;
      if (text.length >= DEDUP_MIN_CHARS) textHashes[index] = sha256Hex12(text);
      if (text === original) return msg;
      return { ...msg, content };
    });
  } else if (Array.isArray(body.messages)) {
    body.messages.forEach((msg, index) => {
      if (msg.role !== "tool") return;
      const text = contentToText(msg.content);
      cleanedText[index] = text;
      if (text.length >= DEDUP_MIN_CHARS) textHashes[index] = sha256Hex12(text);
    });
  }

  let referenced = new Set();
  if (Array.isArray(body.messages)) {
    const deduped = dedupTailMessages(body.messages, { cleanedText, textHashes, protectedPrefixEnd });
    body.messages = deduped.messages;
    cuts.tailDedupTextTokens = deduped.tailDedupTextTokens;
    cuts.tailDedupImagesCount = deduped.tailDedupImagesCount;
    referenced = deduped.referenced || referenced;
  }

  if (Array.isArray(body.messages)) {
    const keep = settings.keepRecentToolMessages ?? 2;
    const protectedTools = protectedToolIndexes(body.messages, keep);
    const truncationMode = settings.historyTruncation || "free-only";
    // Which messages count as "older" changes every turn, which would rewrite cached bytes.
    const allowOlderTruncation =
      !cacheSafe && (truncationMode === "always" || (truncationMode === "free-only" && provider?.isFree));

    body.messages = body.messages.map((msg, index) => {
      if (msg.role !== "tool" || index <= protectedPrefixEnd) return msg;
      // In cache-safe mode the size cap must not depend on whether a later turn repeats this output.
      if (!cacheSafe && referenced.has(index)) return msg;
      const original = contentToText(msg.content);
      let text = original;
      const isOlder = !protectedTools.has(index);
      if (allowOlderTruncation && isOlder && text.length > (settings.olderToolMaxChars ?? 600)) {
        const id = spillBlob(blobSafe(original), blobDir, runtime.writeBlobs);
        text = `${sliceText(text, Number(settings.olderToolMaxChars ?? 600))}\n[truncated older tool output; full raw output saved: blob:${id}]`;
      }
      if (compression === "aggressive" && text.length > (settings.singleToolMaxChars ?? 12000)) {
        const id = spillBlob(blobSafe(original), blobDir, runtime.writeBlobs);
        text = `${sliceText(text, Number(settings.singleToolMaxChars ?? 12000))}\n[truncated; full raw output saved: blob:${id}]`;
      }
      if (text === original) return msg;
      return { ...msg, content: replaceToolText(msg.content, text) };
    });
  }

  if (!cacheSafe && Array.isArray(body.messages)) {
    const trimmed = trimOlderNarration(body.messages, provider, settings);
    body.messages = trimmed.messages;
    cuts.narrationTrimmedTokens = trimmed.saved;
  }

  if (!cacheSafe && Array.isArray(body.messages) && shouldRunMemorySweep(provider, settings, promptTokenEstimate(body))) {
    const swept = sweepWorkingMemory(body.messages, {
      blobDir,
      keepRecentToolMessages: settings.keepRecentToolMessages ?? 2,
      referenced,
      writeBlobs: runtime.writeBlobs,
    });
    body.messages = swept.messages;
    cuts.memorySupersededCount = swept.memorySupersededCount;
    cuts.memoryErrorsCollapsedCount = swept.memoryErrorsCollapsedCount;
    cuts.memorySweepTokensSaved = swept.memorySweepTokensSaved;
  }

  const cacheDecision = runtime.observePrefix === false
    ? { attach: false, reason: "", hash: "", prefixTokens: 0 }
    : decideCacheControl(provider, body, runtime.now || Date.now());
  // Extra marks next to the caller's could cache trimmed bytes or exceed the provider's breakpoint limit.
  const attach = cacheDecision.attach && !(cacheSafe && hasCallerCacheMarks(input));
  // Providers that cannot take marks may reject the request, so only keep them where they mean something.
  const keepMarks = provider?.explicitCacheControl || (cacheSafe && (runtime.cacheSafe === true || provider?.cacheSafe === true || provider?.dialect === "anthropic"));
  if (keepMarks) {
    if (attach && Array.isArray(body.messages)) {
      body.messages = attachCacheControl(body.messages);
    }
    // Keep caller cache_control marks when this provider allows them. Do not invent marks unless attaching.
  } else {
    body.messages = stripCacheControl(body.messages);
    body.tools = stripCacheControl(body.tools);
    delete body.cache_control;
  }

  const forwardedTokens = promptTokenEstimate(body);
  return {
    body,
    rawTokens,
    forwardedTokens,
    tokensStripped: Math.max(0, rawTokens - forwardedTokens),
    cuts,
    cacheSkipReason: cacheDecision.reason || "",
    cacheControlAttached: Boolean(attach && keepMarks),
    cacheSafe,
    prefixAnatomy: buildPrefixAnatomy(body),
    originalTools,
    dynamicPrunedNames,
  };
}

export async function optimizeRequestAsync(input, provider, settings, profile, runtime = {}) {
  const lead = applyLeadTransforms(input, provider, settings, profile, runtime);
  let source = lead.body;
  let vision = { imageCacheHits: 0, imageCacheMisses: 0, imageTokensSavedEst: 0 };
  if (runtime.skipVisionOffload !== true) {
    const offloaded = await applyVisionOffload(source, {
      provider,
      profile,
      settings,
      headers: runtime.headers || {},
      runtime,
      sidecar: runtime.sidecarDescribe,
    });
    source = offloaded.body;
    vision = offloaded;
  }
  const optimized = optimizeRequest(source, provider, settings, profile, {
    ...runtime,
    // Lead transforms and vision offload do not change the decision made on the caller's request.
    cacheSafe: isCacheSafe(input, provider, settings, runtime) || runtime.cacheSafe,
    leadApplied: true,
    leadSecrets: lead.secrets,
  });
  optimized.cuts.imageCacheHits = vision.imageCacheHits || 0;
  optimized.cuts.imageCacheMisses = vision.imageCacheMisses || 0;
  optimized.cuts.imageTokensSavedEst = vision.imageTokensSavedEst || 0;
  return optimized;
}

function contentLooksLikeImage(part) {
  if (typeof part === "string") return /^data:image\//i.test(part.trim());
  if (!part || typeof part !== "object") return false;
  const type = part.type;
  return type === "image_url" || type === "image" || type === "input_image" || Boolean(part.image_url || part.image);
}

export function detectCapabilities(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let hasImages = false;
  for (const msg of messages) {
    const content = msg?.content;
    if (typeof content === "string" || (content && typeof content === "object" && !Array.isArray(content))) {
      if (contentLooksLikeImage(content)) hasImages = true;
      continue;
    }
    const parts = Array.isArray(content) ? content : [];
    for (const part of parts) {
      if (contentLooksLikeImage(part)) hasImages = true;
    }
  }
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  return { hasImages, hasTools };
}

// Content-aware rules for large non-file outputs. Each one looks only at the text it is given.
const CONTENT_AWARE_MIN_CHARS = 1500;
const MIN_COLLAPSE_RUN = 5;
const JSON_ARRAY_MIN_CHARS = 3000;
const JSON_ARRAY_MIN_ITEMS = 12;
const JSON_ARRAY_MAX_RATIO = 0.7;

// Marks used by node:test, jest, vitest, and TAP, then the pytest, cargo, and go equivalents.
const PASSING_LINE = /^\s*(?:✔|✓|PASS |ok |--- PASS: |=== (?:RUN|PAUSE|CONT) )|^test \S.* \.\.\. ok$|\sPASSED(?:\s+\[\s*\d+%\])?$/;
// `ok  <package> 0.2s` is go's per-package summary, not a single test.
const GO_PACKAGE_SUMMARY = /^ok\s+\S+\s+(?:\d+(?:\.\d+)?s\b|\(cached\))/;
const BUILD_NOISE_LINE = /^\s*(?:(?:Compiling|Checking|Documenting|Downloading|Downloaded|Fetching|Installing|Collecting|Unpacking|Resolving|Updating|Locking|Adding|Building wheel|Using cached|Requirement already satisfied:|Setting up|Preparing to unpack|Selecting previously|Get:\d|Hit:\d|npm (?:http|timing|sill|verb)) |[0-9a-f]{12}: (?:Pulling fs layer|Waiting|Downloading|Extracting|Verifying Checksum|Download complete|Pull complete|Already exists))/;
const PROBLEM_LINE = /\b(?:warn(?:ing)?|errors?|err!|fail(?:ed|ure|s)?|exception|fatal|panic|deprecated|vulnerabilit(?:y|ies))\b/i;
const PROBLEM_TEXT = /error|warn|fail|exception/i;

// `--- PASS: TestX` is go test output, not the header of a diff.
export function isUnifiedDiff(text) {
  return looksLikeDiff(stripAnsi(text).replace(/^--- (?:PASS|FAIL|SKIP): .*$/gm, ""));
}

// Progress bars redraw one line with `\r`. Only the last frame was ever visible.
function resolveProgressFrames(text) {
  return text
    .split("\n")
    .map((line) => {
      // The lookbehind tries each run of \r once, so long runs stay linear.
      const body = line.replace(/(?<!\r)\r+$/, "");
      if (!body.includes("\r")) return line;
      return `${body.slice(body.lastIndexOf("\r") + 1)}${line.endsWith("\r") ? "\r" : ""}`;
    })
    .join("\n");
}

function collapseLineRuns(text, matches, label) {
  const lines = text.split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    let j = i;
    while (j < lines.length && matches(lines[j].trimEnd())) j += 1;
    if (j - i >= MIN_COLLAPSE_RUN) out.push(`[... ${j - i} ${label} omitted ...]`);
    else for (let k = i; k < Math.max(j, i + 1); k += 1) out.push(lines[k]);
    i = Math.max(j, i + 1);
  }
  return out.join("\n");
}

const isPassingTestLine = (line) => PASSING_LINE.test(line) && !GO_PACKAGE_SUMMARY.test(line);
const isBuildNoiseLine = (line) => BUILD_NOISE_LINE.test(line) && !PROBLEM_LINE.test(line);

function mentionsProblem(value) {
  if (typeof value === "string") return PROBLEM_TEXT.test(value);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => (!Array.isArray(value) && PROBLEM_TEXT.test(key)) || mentionsProblem(child));
}

// Returns null when the text is not a large array of objects.
function parseLargeObjectArray(text) {
  const trimmed = text.trim();
  if (trimmed.length <= JSON_ARRAY_MIN_CHARS || !trimmed.startsWith("[") || jsonRawHasUnsafeInteger(trimmed)) return null;
  let items;
  try {
    items = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!Array.isArray(items) || items.length < JSON_ARRAY_MIN_ITEMS) return null;
  if (!items.every((item) => item && typeof item === "object" && !Array.isArray(item))) return null;
  return jsonUnsafeToRewrite(trimmed, items) ? null : items;
}

// Keeps the first 3 items, the last 2, and any that mention a problem. Each gap becomes a count.
function sampleJsonArray(text, items) {
  const out = [];
  let omitted = 0;
  items.forEach((item, index) => {
    if (index < 3 || index >= items.length - 2 || mentionsProblem(item)) {
      if (omitted) out.push({ _omitted: omitted });
      omitted = 0;
      out.push(item);
    } else {
      omitted += 1;
    }
  });
  const next = JSON.stringify(out);
  return next.length <= text.length * JSON_ARRAY_MAX_RATIO ? next : text;
}

// Tools that run commands or code. Their output may be a file printed by any means, such as cat, jq, or a script.
const RUNNER_TOOL = /bash|shell|terminal|\b(?:pwsh|cmd|command|exec|stdin|console|process|python|repl|code|script)\b/i;

// Lossless-enough cleanup for tool output that is neither a file read nor a diff.
function compressNativeOutput(text, compression, toolName) {
  const large = text.length > CONTENT_AWARE_MIN_CHARS;
  const items = large ? parseLargeObjectArray(text) : null;
  if (items && !RUNNER_TOOL.test(toolNameWords(toolName))) {
    const sampled = sampleJsonArray(text, items);
    if (sampled !== text) return sampled;
  }
  let next = large && !items ? resolveProgressFrames(text) : text;
  next = stripLogNoise(next, compression).text;
  if (compression === "aggressive") next = next.replace(/(?<=[^ \t\n])[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
  if (large && !items) {
    next = collapseLineRuns(next, isPassingTestLine, "passing test lines");
    next = collapseLineRuns(next, isBuildNoiseLine, "build/install lines");
  }
  return next;
}

// Same-protocol trimmers. Clients resend the whole history, so every tool output is trimmed on every turn, wherever
// it sits relative to cache breakpoints. The result depends only on the output, its tool call, and the settings,
// which keeps the bytes a provider cached on one turn identical on the next.
function trimNativeText(text, call, settings, runtime) {
  const compression = runtime.compression || "aggressive";
  if (compression === "off") return text;
  let next = text;
  // File contents and diffs must stay exact for later edits, and an unknown tool may have read a file.
  const toolName = call?.name;
  if (toolName && classifyContentKind(toolName) !== "file" && !isFileReadCall(call) && !isUnifiedDiff(text)) {
    next = compressNativeOutput(text, compression, toolName);
  }
  // Anthropic rejects an empty text block, so output that is only escape codes stays as it was.
  if (!next.trim() || next.length > text.length) next = text;
  const max = Number(settings?.singleToolMaxChars ?? 12000);
  if (max > 0 && next.length > max) {
    const kept = sliceText(next, max);
    const marker = (id) => `\n[truncated; full raw output saved: blob:${id}]`;
    // A cap close to the output size would otherwise make it longer.
    if (kept.length + marker("0".repeat(16)).length < next.length) {
      next = `${kept}${marker(spillBlob(text, runtime.blobSpilloverDir || path.join(process.cwd(), "blobs"), runtime.writeBlobs))}`;
    }
  }
  return next;
}

// How long one output would be after the lossless-enough cleanup above, size cap aside. Writes nothing.
export function nativeTrimmedLength(text, call, compression = "light") {
  return trimNativeText(text, call, { singleToolMaxChars: 0 }, { compression, writeBlobs: false }).length;
}

function trimNativeContent(content, fn) {
  if (typeof content === "string") return fn(content);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((part) => {
    if (!part || typeof part.text !== "string") return part;
    const text = fn(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? next : content;
}

function nativeResult(input, body) {
  const rawTokens = estimateTokensFromBody(input);
  const forwardedTokens = body === input ? rawTokens : estimateTokensFromBody(body);
  return { body, rawTokens, forwardedTokens, tokensStripped: Math.max(0, rawTokens - forwardedTokens) };
}

export function optimizeNativeAnthropicTrailing(body, settings = {}, runtime = {}) {
  const messages = body?.messages;
  if (!Array.isArray(messages)) return nativeResult(body, body);
  const calls = new Map();
  let changed = false;
  const next = messages.map((msg) => {
    if (!Array.isArray(msg?.content)) return msg;
    for (const block of msg.content) if (block?.type === "tool_use") calls.set(block.id, { name: block.name, arguments: block.input });
    if (msg.role !== "user") return msg;
    let touched = false;
    const content = msg.content.map((block) => {
      if (block?.type !== "tool_result") return block;
      const trimmed = trimNativeContent(block.content, (text) => trimNativeText(text, calls.get(block.tool_use_id), settings, runtime));
      if (trimmed === block.content) return block;
      touched = true;
      return { ...block, content: trimmed };
    });
    if (!touched) return msg;
    changed = true;
    return { ...msg, content };
  });
  return nativeResult(body, changed ? { ...body, messages: next } : body);
}

export function optimizeNativeResponsesTrailing(body, settings = {}, runtime = {}) {
  const input = body?.input;
  if (!Array.isArray(input)) return nativeResult(body, body);
  const calls = new Map();
  let changed = false;
  const next = input.map((item) => {
    if (item?.type === "function_call" || item?.type === "custom_tool_call") calls.set(item.call_id, { name: item.name, arguments: item.arguments ?? item.input });
    if (item?.type !== "function_call_output" && item?.type !== "custom_tool_call_output") return item;
    const output = trimNativeContent(item.output, (text) => trimNativeText(text, calls.get(item.call_id), settings, runtime));
    if (output === item.output) return item;
    changed = true;
    return { ...item, output };
  });
  return nativeResult(body, changed ? { ...body, input: next } : body);
}
