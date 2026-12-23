import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { stingyHome, ensureHome, atomicWriteJson, restrictDir } from "./config.js";
import { redactSecrets } from "./redact.js";

const DATA_IMAGE_RE = /^data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i;
const DESCRIBE_PROMPT =
  "Describe this image tersely and factually for an AI agent: layout, visible text, buttons/labels, error messages, numbers, and state. No filler.";
const IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const INFLIGHT_MAX = 64;
const INFLIGHT_TTL_MS = 60 * 1000;

let cachePathOverride = null;
let memoryCache = null;
const inFlightSidecars = new Map();

export function resetInFlightSidecars() {
  inFlightSidecars.clear();
}

function pruneInFlight(now = Date.now()) {
  for (const [key, entry] of inFlightSidecars) {
    if (!entry || now - (entry.at || 0) > INFLIGHT_TTL_MS) inFlightSidecars.delete(key);
  }
  while (inFlightSidecars.size > INFLIGHT_MAX) {
    const oldest = inFlightSidecars.keys().next().value;
    inFlightSidecars.delete(oldest);
  }
}

export function isInlineImageSource(source) {
  return DATA_IMAGE_RE.test(String(source || "").trim());
}

export function setImageCachePath(file) {
  cachePathOverride = file || null;
  memoryCache = null;
}

export function imageCachePath() {
  return cachePathOverride || path.join(stingyHome(), "image-cache.json");
}

export function resetImageCacheForTests() {
  memoryCache = null;
  inFlightSidecars.clear();
}

function emptyCache() {
  return { version: 1, order: [], entries: {} };
}

export function loadImageCache() {
  if (memoryCache) return memoryCache;
  const file = imageCachePath();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    memoryCache = {
      version: 1,
      order: Array.isArray(parsed.order) ? parsed.order : Object.keys(parsed.entries || {}),
      entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
    };
  } catch {
    memoryCache = emptyCache();
  }
  return memoryCache;
}

export function saveImageCache(cache = loadImageCache()) {
  ensureHome();
  const file = imageCachePath();
  restrictDir(path.dirname(file));
  atomicWriteJson(file, {
    version: 1,
    order: cache.order,
    entries: cache.entries,
  });
  memoryCache = cache;
}

export function imageCacheSize() {
  return Object.keys(loadImageCache().entries).length;
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function imageCacheKey(source) {
  const text = String(source || "");
  const data = text.match(DATA_IMAGE_RE);
  if (data) return sha256Hex(Buffer.from(data[1].replace(/\s+/g, ""), "base64"));
  if (/^https?:\/\//i.test(text)) return sha256Hex(text);
  if (text) return sha256Hex(text);
  return "";
}

function touchOrder(cache, key) {
  cache.order = cache.order.filter((item) => item !== key);
  cache.order.push(key);
}

function evictIfNeeded(cache, maxEntries) {
  const limit = Math.max(1, Number(maxEntries) || 500);
  while (cache.order.length > limit) {
    const oldest = cache.order.shift();
    if (oldest) delete cache.entries[oldest];
  }
}

function entryExpired(entry, now = Date.now()) {
  const created = Date.parse(entry?.createdAt || "") || 0;
  return created > 0 && now - created > IMAGE_CACHE_TTL_MS;
}

function pruneExpired(cache, now = Date.now()) {
  for (const key of [...cache.order]) {
    if (entryExpired(cache.entries[key], now)) {
      delete cache.entries[key];
      cache.order = cache.order.filter((item) => item !== key);
    }
  }
}

export function lookupCachedImage(key, maxEntries = 500) {
  if (!key) return null;
  const cache = loadImageCache();
  const before = cache.order.length;
  pruneExpired(cache);
  if (cache.order.length !== before) saveImageCache(cache);
  const entry = cache.entries[key];
  if (entry?.description) entry.description = redactSecrets(entry.description);
  if (!entry || entryExpired(entry)) {
    if (entry) {
      delete cache.entries[key];
      cache.order = cache.order.filter((item) => item !== key);
      saveImageCache(cache);
    }
    return null;
  }
  entry.hits = (entry.hits || 0) + 1;
  touchOrder(cache, key);
  evictIfNeeded(cache, maxEntries);
  saveImageCache(cache);
  return entry;
}

export function storeCachedImage(key, value, maxEntries = 500) {
  const cache = loadImageCache();
  cache.entries[key] = {
    description: redactSecrets(String(value.description || "").trim()),
    sidecarModel: value.sidecarModel || "",
    createdAt: value.createdAt || new Date().toISOString(),
    bytes: Number(value.bytes) || 0,
    hits: Number(value.hits) || 0,
  };
  touchOrder(cache, key);
  evictIfNeeded(cache, maxEntries);
  saveImageCache(cache);
  return cache.entries[key];
}

function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

export function imageSourceFromPart(part) {
  if (!part) return "";
  if (typeof part === "string") {
    if (DATA_IMAGE_RE.test(part) || /^https?:\/\//i.test(part)) return part;
    return "";
  }
  if (typeof part !== "object") return "";
  if (typeof part.image_url === "string") return part.image_url;
  if (part.image_url?.url) return part.image_url.url;
  if (typeof part.image === "string") return part.image;
  if (part.source?.type === "base64" && part.source?.data) {
    return `data:${part.source.media_type || "image/png"};base64,${part.source.data}`;
  }
  if (part.source?.type === "url" && part.source?.url) return part.source.url;
  return "";
}

function sourceBytes(source) {
  const data = String(source || "").match(DATA_IMAGE_RE);
  if (data) return Buffer.from(data[1].replace(/\s+/g, ""), "base64").length;
  return Buffer.byteLength(String(source || ""));
}

function replacementText(hash, description) {
  return `[Cached image (${hash.slice(0, 12)}): ${description}]`;
}

function cloneMessages(messages) {
  return JSON.parse(JSON.stringify(messages || []));
}

function collectImageSlots(messages) {
  const slots = [];
  (messages || []).forEach((msg, messageIndex) => {
    if (typeof msg?.content === "string") {
      const source = imageSourceFromPart(msg.content);
      if (source) slots.push({ messageIndex, partIndex: null, source, part: msg.content });
      return;
    }
    if (!Array.isArray(msg?.content)) return;
    msg.content.forEach((part, partIndex) => {
      const source = imageSourceFromPart(part);
      if (source) slots.push({ messageIndex, partIndex, source, part });
    });
  });
  return slots;
}

function replaceSlot(messages, slot, text) {
  const msg = messages[slot.messageIndex];
  if (slot.partIndex == null) {
    messages[slot.messageIndex] = { ...msg, content: text };
    return;
  }
  const content = msg.content.map((part, index) => (index === slot.partIndex ? { type: "text", text } : part));
  messages[slot.messageIndex] = { ...msg, content };
}

export function rawVisionRequested(headers = {}) {
  const value = headers["x-stingy-raw-vision"] ?? headers["X-Stingy-Raw-Vision"];
  return String(value || "") === "1";
}

export function sidecarRequested(headers = {}, runtime = {}) {
  return runtime.sidecar === true;
}

export function shouldVisionOffload({ provider, profile, headers, runtime, settings }) {
  if (sidecarRequested(headers, runtime)) return false;
  if (rawVisionRequested(headers)) return false;
  if ((profile?.visionOffload || "off") !== "sidecar") return false;
  if (provider?.isFree !== false) return false;
  return true;
}

export function freeVisionSidecarAllowed(settings = {}) {
  return settings?.allowFreeVisionSidecar !== false;
}

async function describeWithSidecar(slot, sidecar) {
  const result = await sidecar({
    prompt: DESCRIBE_PROMPT,
    maxTokens: 300,
    image: slot.part,
    source: slot.source,
  });
  const description = redactSecrets(String(result?.description || "").trim());
  if (!description) throw new Error("empty sidecar description");
  return {
    description,
    sidecarModel: result.sidecarModel || "",
  };
}

async function describeCoalesced(key, slot, sidecar) {
  pruneInFlight();
  const existing = inFlightSidecars.get(key);
  if (existing?.promise) return existing.promise;
  const promise = describeWithSidecar(slot, sidecar).finally(() => {
    const current = inFlightSidecars.get(key);
    if (current?.promise === promise) inFlightSidecars.delete(key);
  });
  inFlightSidecars.set(key, { promise, at: Date.now() });
  pruneInFlight();
  return promise;
}

export async function applyVisionOffload(body, options = {}) {
  const stats = { imageCacheHits: 0, imageCacheMisses: 0, imageTokensSavedEst: 0 };
  const messages = Array.isArray(body?.messages) ? cloneMessages(body.messages) : [];
  if (!shouldVisionOffload(options)) return { body, ...stats, imageCacheSize: imageCacheSize() };

  const maxEntries = options.settings?.imageCacheMaxEntries ?? 500;
  const slots = collectImageSlots(messages);
  for (const slot of slots) {
    const key = imageCacheKey(slot.source);
    if (!key) continue;
    if (!isInlineImageSource(slot.source)) continue;
    const originalTokens = estimateTokensFromText(typeof slot.part === "string" ? slot.part : JSON.stringify(slot.part));
    try {
      const cached = lookupCachedImage(key, maxEntries);
      if (cached?.description) {
        const text = replacementText(key, redactSecrets(cached.description));
        replaceSlot(messages, slot, text);
        stats.imageCacheHits += 1;
        stats.imageTokensSavedEst += Math.max(0, originalTokens - estimateTokensFromText(text));
        continue;
      }
      if (typeof options.sidecar !== "function") continue;
      stats.imageCacheMisses += 1;
      const described = await describeCoalesced(key, slot, options.sidecar);
      storeCachedImage(
        key,
        {
          description: described.description,
          sidecarModel: described.sidecarModel,
          createdAt: new Date().toISOString(),
          bytes: sourceBytes(slot.source),
          hits: 0,
        },
        maxEntries,
      );
      const text = replacementText(key, redactSecrets(described.description));
      replaceSlot(messages, slot, text);
      stats.imageTokensSavedEst += Math.max(0, originalTokens - estimateTokensFromText(text));
    } catch {
      // Keep the original image block if the sidecar fails or times out.
    }
  }

  return {
    body: { ...body, messages },
    ...stats,
    imageCacheSize: imageCacheSize(),
  };
}

export { DESCRIBE_PROMPT };
