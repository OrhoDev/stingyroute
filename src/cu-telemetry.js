// Read-only computer-use observability: screenshot and snapshot counts, image token estimates, coordinate-safety
// warnings and prompt-cache advice for stateless screenshot planners. Nothing here changes a request, an image or a
// reply. Held in memory and bounded. STINGYROUTE_CU_TELEMETRY=off turns it off.
import crypto from "node:crypto";
import { looksLikeTree } from "./dom-filter.js";
import { runtimeLane } from "./runtimes.js";
import { estimateTokensFromText } from "./optimizer.js";
import { replyRates } from "./pricing.js";
import { redactLogText } from "./redact.js";

export const CU_LIMITS = { sessions: 100, hashes: 2000, warnings: 20 };

// Anthropic vision tiers. Claude 4.7 and later take the larger one.
const HIGH_TIER = { edge: 2576, tokens: 4784 };
const STANDARD_TIER = { edge: 1568, tokens: 1568 };
const OPENAI_MAX_PATCHES = 30000;
const HEADER_BYTES = 64 * 1024;
// The largest side a provider takes. A header that claims more is damaged.
const MAX_SIDE = 65535;

const sessions = new Map();

export function resetCuTelemetry() {
  sessions.clear();
}

const enabled = () => !/^(0|off|false)$/i.test(String(process.env.STINGYROUTE_CU_TELEMETRY || ""));
const clean = (value, max = 80) => redactLogText(String(value || "")).slice(0, max);
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

// --- Image headers --------------------------------------------------------------------------------------------------

function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.toString("latin1", 12, 16) !== "IHDR") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 <= buf.length) {
    if (buf[at] !== 0xff) return null;
    const marker = buf[at + 1];
    if (marker === 0xff) {
      at += 1;
    } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: buf.readUInt16BE(at + 7), height: buf.readUInt16BE(at + 5) };
    } else {
      at += 2 + buf.readUInt16BE(at + 2);
    }
  }
  return null;
}

function webpSize(buf) {
  if (buf.length < 30 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return null;
  const chunk = buf.toString("latin1", 12, 16);
  if (chunk === "VP8 ") return buf.readUIntBE(23, 3) !== 0x9d012a ? null : { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L") {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
  return null;
}

const sizeOf = (buf) => {
  const size = pngSize(buf) || jpegSize(buf) || webpSize(buf);
  return size && size.width > 0 && size.height > 0 && size.width <= MAX_SIDE && size.height <= MAX_SIDE ? size : null;
};

// Width and height from the file header of base64 PNG, JPEG or WebP data, or null. No pixels are decoded.
export function imageDimensions(base64) {
  if (typeof base64 !== "string") return null;
  const head = Math.ceil(HEADER_BYTES / 3) * 4;
  const size = sizeOf(Buffer.from(base64.slice(0, head), "base64"));
  // Only a JPEG can have its size further in, behind large metadata.
  if (size || base64.length <= head || !base64.startsWith("/9j/")) return size;
  return sizeOf(Buffer.from(base64, "base64"));
}

// --- Token formulas -------------------------------------------------------------------------------------------------

export function anthropicTier(model) {
  const name = String(model || "").toLowerCase();
  const found = /claude-(?:[a-z]+-)?(\d+)(?:[-.](\d{1,2})(?!\d))?/.exec(name);
  if (!found) return HIGH_TIER;
  const major = Number(found[1]);
  return major > 4 || (major === 4 && Number(found[2] || 0) >= 7) ? HIGH_TIER : STANDARD_TIER;
}

const patches = (width, height, size) => Math.ceil(width / size) * Math.ceil(height / size);

// Shrinks (never enlarges) until both the long edge and the patch count fit.
function fit(width, height, patch, maxEdge, maxPatches) {
  let scale = Math.min(1, maxEdge / Math.max(width, height));
  const scaled = (side) => Math.max(1, Math.round(side * scale));
  let w = scaled(width);
  let h = scaled(height);
  while (patches(w, h, patch) > maxPatches && scale > 0.01) {
    scale *= 0.995;
    w = scaled(width);
    h = scaled(height);
  }
  return patches(w, h, patch);
}

// ceil(w / 28) x ceil(h / 28), after the downscaling Anthropic applies above the model's limits.
export function anthropicImageTokens(width, height, model) {
  const tier = anthropicTier(model);
  return fit(width, height, 28, tier.edge, tier.tokens);
}

// ceil(patches x 1.2) with 32 px patches. "auto" and "original" keep the size.
export function openaiImageTokens(width, height, detail = "auto") {
  let count = patches(width, height, 32);
  if (detail === "low") count = fit(width, height, 32, 512, Infinity);
  else if (detail === "high") count = fit(width, height, 32, Infinity, 2500);
  // count * 6 / 5 keeps whole results whole, which count * 1.2 does not.
  return Math.ceil((count * 6) / 5);
}

// 258 tokens per 768 px tile. An image up to 384 px on both sides is one tile, so it needs no case of its own.
export function geminiImageTokens(width, height) {
  return patches(width, height, 768) * 258;
}

const familyOf = (model) => {
  const name = String(model || "").toLowerCase();
  if (/claude/.test(name)) return "anthropic";
  if (/gemini/.test(name)) return "gemini";
  return /(?:^|[/:])(?:gpt|o\d|computer-use|codex)/.test(name) ? "openai" : "";
};

// Null when no published formula covers the model.
function imageTokens(image, family, model) {
  if (!image.width || !family) return null;
  if (family === "gemini") return geminiImageTokens(image.width, image.height);
  return family === "anthropic" ? anthropicImageTokens(image.width, image.height, model) : openaiImageTokens(image.width, image.height, image.detail);
}

// --- Reading a request ----------------------------------------------------------------------------------------------

const DATA_URL = /^data:image\/[a-z+.-]+;base64,/i;
// Zoom crops have their own size and leave the coordinate space alone.
const SCREEN_TOOL = /(?:^|__|\.)computer(?:_use)?(?:$|__)|computer[_-]use|browser|screenshot|playwright|puppeteer|chrome|devtools/i;
const REF_TOKEN = /\[ref(?:=[A-Za-z0-9]+|_\d+)\]/;
const SNAPSHOT_SECTION = /Snapshot changes since r\d+|^\s*#{0,6}\s*Snapshot r\d+|^### Snapshot\b/m;

function inlineImage(part) {
  if (!part || typeof part !== "object") return null;
  const source = part.source;
  if (part.type === "image" && source) return source.type === "base64" ? { data: source.data } : { data: null };
  if (part.inlineData || part.inline_data) {
    const inline = part.inlineData || part.inline_data;
    return /^image\//i.test(String(inline.mimeType || inline.mime_type || "")) ? { data: inline.data } : null;
  }
  if (part.type === "image_url" || part.type === "input_image" || part.type === "computer_screenshot") {
    const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
    const head = typeof url === "string" ? DATA_URL.exec(url.slice(0, 64))?.[0] : "";
    return { data: head ? url.slice(head.length) : null, detail: part.detail || part.image_url?.detail };
  }
  return null;
}

// Every image and tool result text of a request, in any of the Anthropic, Chat, Responses or Gemini shapes.
export function readRequest(body) {
  const history = body?.messages || body?.input || body?.contents;
  const images = [];
  const texts = [];
  const calls = new Map();
  let users = 0;
  let lastModel = -1;
  if (!Array.isArray(history)) return { images, texts, users, hasModelTurn: false, firstUser: null };
  let firstUser = null;

  const isModel = (item) => item?.role === "assistant" || item?.role === "model" || item?.type === "reasoning" || /_call$/.test(String(item?.type || ""));
  history.forEach((item, index) => {
    if (isModel(item)) lastModel = index;
  });

  const note = (call) => call?.id && calls.set(call.id, String(call.name || ""));
  const visit = (content, origin, index) => {
    if (typeof content === "string") {
      if (origin.tool) texts.push({ text: content, arrived: index > lastModel });
      return;
    }
    if (Array.isArray(content)) {
      for (const part of content) visit(part, origin, index);
      return;
    }
    if (!content || typeof content !== "object") return;
    if (content.type === "tool_result") {
      const name = calls.get(content.tool_use_id) || "";
      const screen = SCREEN_TOOL.test(name) || content.toolset_name === "computer" || content.toolset_name === "browser";
      visit(content.content, { tool: true, screen: screen && !/zoom/i.test(name) }, index);
      return;
    }
    const image = inlineImage(content);
    if (image) images.push({ ...image, arrived: index > lastModel, tool: origin.tool, screen: origin.screen });
    else if (origin.tool && typeof content.text === "string") texts.push({ text: content.text, arrived: index > lastModel });
  };

  history.forEach((item, index) => {
    if (!item || typeof item !== "object") return;
    if (/^(?:function|custom_tool|computer)_call$/.test(String(item.type))) note({ id: item.call_id, name: item.type === "computer_call" ? "computer" : item.name });
    for (const call of item.tool_calls || []) note({ id: call?.id, name: call?.function?.name });
    if (item.role === "assistant" || item.role === "model") {
      for (const block of Array.isArray(item.content) ? item.content : []) if (block?.type === "tool_use") note(block);
      return;
    }
    if (/_call_output$/.test(String(item.type))) {
      const name = calls.get(item.call_id) || "";
      visit(item.output, { tool: true, screen: item.type === "computer_call_output" || SCREEN_TOOL.test(name) }, index);
    } else if (item.role === "tool") {
      visit(item.content, { tool: true, screen: SCREEN_TOOL.test(calls.get(item.tool_call_id) || "") }, index);
    } else if (Array.isArray(item.parts)) {
      for (const part of item.parts) {
        const response = part?.functionResponse;
        if (response) visit(Object.values(response.response || {}), { tool: true, screen: SCREEN_TOOL.test(String(response.name)) }, index);
        else visit(part, { tool: false, screen: false }, index);
      }
      if (item.role !== "model") users += 1;
    } else if (item.role === "user") {
      users += 1;
      firstUser ??= item.content;
      visit(item.content, { tool: false, screen: false }, index);
    }
  });
  return { images, texts, users, hasModelTurn: lastModel >= 0, firstUser };
}

function systemText(body) {
  const parts = [body.system, body.instructions, body.systemInstruction];
  for (const item of Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []) {
    if (item?.role === "system" || item?.role === "developer") parts.push(item.content);
  }
  const present = parts.filter((part) => part != null);
  return present.length ? JSON.stringify(present) : "";
}

const hasCacheControl = (body) => Boolean(body) && (Boolean(body.cache_control) || [body.system, body.tools, ...(body.messages || []).map((item) => item?.content)]
  .some((list) => Array.isArray(list) && list.some((block) => block?.cache_control)));

// --- Sessions -------------------------------------------------------------------------------------------------------

const header = (headers, name) => String(headers?.[name] || "").trim();

// A stateless planner sends one screenshot question with no history and no tools, so its conversation changes every
// turn. Those requests are grouped by client instead.
function sessionKey(headers, body, request, stateless) {
  const lane = runtimeLane(headers);
  const named = lane ? `${lane.session}|${lane.agent}`
    : header(headers, "x-stingyroute-session") || header(headers, "x-claude-code-session-id") || header(headers, "x-session-id")
      || header(headers, "session_id") || header(headers, "session-id") || body.prompt_cache_key || body.metadata?.user_id;
  if (named) return sha(JSON.stringify([named, header(headers, "x-claude-code-agent-id")]));
  return sha(stateless ? `client:${header(headers, "user-agent")}` : JSON.stringify(request.firstUser ?? body.contents?.[0] ?? null));
}

function emptySession(id, client) {
  return {
    id, client, model: "", requests: 0, stateless: false,
    screenshotsSent: 0, uniqueScreenshots: 0, repeatedScreenshots: 0, unmeasuredImages: 0,
    imageTokens: 0, snapshotBytes: 0, lastWidth: 0, lastHeight: 0, dimensionChanges: 0,
    inputTokens: 0, imageInputTokens: 0, inputUsd: 0, imageUsd: 0,
    hashes: new Set(), systems: new Map(), warnings: new Map(), cacheAdvice: null,
  };
}

function warn(row, kind, message) {
  const seen = row.warnings.get(kind);
  if (seen) {
    seen.count += 1;
    seen.message = message;
  } else if (row.warnings.size < CU_LIMITS.warnings) row.warnings.set(kind, { kind, message, count: 1 });
}

const dims = (width, height) => `${width}x${height}`;

// Screen captures only: the first arriving size is compared with the one before it.
function checkCoordinates(row, image, family, model, displayWidth) {
  const { width, height } = image;
  const long = Math.max(width, height);
  const size = dims(width, height);
  if (family === "anthropic") {
    const tier = anthropicTier(model);
    if (long > tier.edge || patches(width, height, 28) > tier.tokens) {
      warn(row, "oversized", `Screenshot ${size} is over the Anthropic limit for this model (${tier.edge} px long edge, ${tier.tokens} visual tokens). Toolset screenshots are rejected and other images are downscaled, which shifts click coordinates. Capture at logical resolution, such as 1280x800.`);
    }
  } else if (long > HIGH_TIER.edge) {
    warn(row, "oversized", `Screenshot ${size} has a long edge over ${HIGH_TIER.edge} px. Check that the client is not sending Retina device pixels.`);
  }
  if (family === "openai" && patches(width, height, 32) > OPENAI_MAX_PATCHES) warn(row, "too-large", `Screenshot ${size} is over OpenAI's ${OPENAI_MAX_PATCHES} patch limit and is rejected.`);
  if (displayWidth && width >= displayWidth * 2) {
    warn(row, "retina", `Screenshot ${size} is ${(width / displayWidth).toFixed(1)}x the declared display width of ${displayWidth}. Clicks will miss unless the client scales coordinates back.`);
  }
  if (row.lastWidth && (row.lastWidth !== width || row.lastHeight !== height)) {
    row.dimensionChanges += 1;
    const from = dims(row.lastWidth, row.lastHeight);
    if (width >= row.lastWidth * 2 && height >= row.lastHeight * 2) {
      warn(row, "retina", `Screenshot size jumped from ${from} to ${size}, which looks like a switch to Retina device pixels. Coordinates from the two sizes do not match.`);
    } else {
      warn(row, "dimension-change", `Screenshot size changed mid-session from ${from} to ${size}. The client must map each click against the screenshot the model saw.`);
    }
  }
  row.lastWidth = width;
  row.lastHeight = height;
}

function adviseCache(row, headers, body, upstream) {
  const anthropic = header(headers, "anthropic-version") || (body.system !== undefined && Array.isArray(body.messages));
  if (!row.stateless || !anthropic || body.system == null || hasCacheControl(body)) return;
  const text = JSON.stringify(body.system);
  const key = sha(text);
  const seen = (row.systems.get(key) || 0) + 1;
  row.systems.set(key, seen);
  while (row.systems.size > CU_LIMITS.warnings) row.systems.delete(row.systems.keys().next().value);
  if (seen < 2) return;
  const tokens = estimateTokensFromText(text);
  // What StingyRoute itself sent: a breakpoint on the system prompt, only one at the end of the request, or none.
  const upstreamMarker = hasCacheControl({ system: upstream?.system }) ? "system" : hasCacheControl(upstream) ? "request" : null;
  const next = {
    system: "StingyRoute added a breakpoint to the system prompt on the request it sent upstream.",
    request: "The request StingyRoute sent upstream carried a cache marker for its end only. With a new screenshot every turn that can pay cache writes and read nothing, so mark the system block itself.",
  }[upstreamMarker] || "If the prompt is long enough for Anthropic's minimum cacheable length, adding cache_control to it would turn repeats into cache reads. A cache write costs more than plain input, so measure it. StingyRoute has not changed the request. settings.cacheBoosters.oneShotScreenshotCache makes it add the marker.";
  row.cacheAdvice = {
    requests: seen,
    systemTokens: tokens,
    upstreamMarker,
    message: `A stateless screenshot planner sent the same system prompt (about ${tokens} tokens) ${seen} times with no cache_control. ${next}`,
  };
}

// Called once per proxied request, after the client has its answer. `usage` is the accounted turn, if there was one.
export function observeComputerUse({ headers, client: body, upstream, usage } = {}, status = 200) {
  if (!enabled() || !body || typeof body !== "object" || status < 200 || status >= 400) return;
  const request = readRequest(body);
  const snapshots = request.texts.filter(({ text, arrived }) => arrived && (REF_TOKEN.test(text) || SNAPSHOT_SECTION.test(text) || looksLikeTree(text)));
  const stateless = request.images.length > 0 && !request.hasModelTurn && request.users === 1 && !(body.tools?.length);
  const system = systemText(body);
  const id = sessionKey(headers || {}, body, request, stateless);
  // A session is only kept once it has shown a screenshot or a snapshot.
  if (!request.images.length && !snapshots.length && !sessions.has(id)) return;

  const row = sessions.get(id) || emptySession(id, clean(header(headers, "user-agent"), 60));
  sessions.delete(id);
  sessions.set(id, row);
  while (sessions.size > CU_LIMITS.sessions) sessions.delete(sessions.keys().next().value);

  const model = clean(usage?.model || body.model, 200);
  const family = familyOf(model) || (header(headers, "anthropic-version") ? "anthropic" : "");
  row.requests += 1;
  row.model = model || row.model;
  row.stateless ||= stateless;
  for (const { text } of snapshots) row.snapshotBytes += Buffer.byteLength(text);

  const displayWidth = Number((body.tools || []).find((tool) => tool?.display_width_px || tool?.display_width)?.[body.tools.some((t) => t?.display_width_px) ? "display_width_px" : "display_width"]) || 0;
  let allTokens = 0;
  let newTokens = 0;
  for (const image of request.images) {
    Object.assign(image, image.data ? imageDimensions(image.data) : null);
    const tokens = imageTokens(image, family, model);
    allTokens += tokens || 0;
    if (!image.arrived) continue;
    newTokens += tokens || 0;
    row.screenshotsSent += 1;
    row.imageTokens += tokens || 0;
    if (tokens == null) row.unmeasuredImages += 1;
    if (typeof image.data === "string") {
      const hash = sha(image.data);
      if (row.hashes.has(hash)) row.repeatedScreenshots += 1;
      else {
        row.uniqueScreenshots += 1;
        row.hashes.add(hash);
        if (row.hashes.size > CU_LIMITS.hashes) row.hashes.delete(row.hashes.values().next().value);
      }
    }
    // A picture the user attached to an ordinary conversation is not a screen capture.
    if (image.width && (image.screen || (stateless && !system.includes("zoom")))) checkCoordinates(row, image, family, model, displayWidth);
  }

  if (usage) addCost(row, usage, allTokens, newTokens);
  adviseCache(row, headers || {}, body, upstream);
}

// Images are part of the input. New ones are priced at the rate new content pays, earlier ones at the cache-read
// rate when the reply shows a cache read.
function addCost(row, { turn, providers, fallback }, allTokens, newTokens) {
  const fresh = Number(turn.inputTokens) || 0;
  const read = Number(turn.cacheReadTokens) || 0;
  const write = Number(turn.cacheWriteTokens) || 0;
  const total = fresh + read + write;
  if (!total) return;
  const rate = replyRates({ ...turn, providers, fallback });
  const inputUsd = (fresh * rate.input + read * rate.cacheRead + write * rate.write) / 1_000_000;
  const newRate = write > 0 ? rate.write : rate.input;
  const imageUsd = (newTokens * newRate + (allTokens - newTokens) * (read > 0 ? rate.cacheRead : newRate)) / 1_000_000;
  row.inputTokens += total;
  row.imageInputTokens += Math.min(allTokens, total);
  row.inputUsd += inputUsd;
  row.imageUsd += Math.min(imageUsd, inputUsd);
}

// The accounted usage of the request in `context`, for the image share of input cost.
export function noteCuUsage(context, turn, options = {}) {
  if (context && turn) context.usage = { model: turn.model, turn, ...options };
}

const share = (part, whole) => (whole > 0 ? part / whole : null);

export function cuStats() {
  const rows = [...sessions.values()].reverse().map(({ hashes, systems, warnings, cacheAdvice, ...row }) => ({
    ...row,
    imageShareOfInputCost: share(row.imageUsd, row.inputUsd),
    imageShareOfInputTokens: share(row.imageInputTokens, row.inputTokens),
    warnings: [...warnings.values()],
    cacheAdvice,
  }));
  const totals = {};
  for (const name of ["requests", "screenshotsSent", "uniqueScreenshots", "repeatedScreenshots", "unmeasuredImages", "imageTokens", "snapshotBytes", "inputTokens", "imageInputTokens", "inputUsd", "imageUsd"]) {
    totals[name] = rows.reduce((sum, row) => sum + row[name], 0);
  }
  totals.imageShareOfInputCost = share(totals.imageUsd, totals.inputUsd);
  totals.imageShareOfInputTokens = share(totals.imageInputTokens, totals.inputTokens);
  return { totals, sessions: rows, findings: cuFindings(rows), estimated: true };
}

// One warning per kind across sessions, newest session first, for the dashboard and `stingyroute doctor`.
export function cuFindings(rows) {
  const found = new Map();
  for (const row of rows) {
    for (const item of [...row.warnings, ...(row.cacheAdvice ? [{ kind: "cache-control", message: row.cacheAdvice.message }] : [])]) {
      if (!found.has(item.kind)) found.set(item.kind, { level: "warn", kind: item.kind, message: item.message });
    }
  }
  return [...found.values()];
}
