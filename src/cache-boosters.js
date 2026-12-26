// Cross-provider prompt-cache boosters. Each one only changes how a request is laid out, never what it asks for.
import crypto from "node:crypto";
import { DEFAULT_CACHE_BOOSTERS } from "./config.js";
import { isOpenAIUrl, isOpenRouterUrl } from "./adapters/http.js";
import { compareToolNames } from "./optimizer.js";
import { jsonUnsafeToRewrite } from "./prefix-diet.js";
import { laneSessionId } from "./agent-guard.js";
import { runtimeSessionId } from "./runtimes.js";

const MIN_AUTO_CACHE_TOKENS = 1024;

export function boosterSettings(settings) {
  return { ...DEFAULT_CACHE_BOOSTERS, ...(settings?.cacheBoosters || {}) };
}

// A booster's choice is fixed for the life of a conversation, so editing settings never rewrites a cached prefix.
const PIN_TTL_MS = 60 * 60 * 1000;
const PIN_MAX = 1000;
const pins = new Map();

export function resetCacheBoosterPins() {
  pins.clear();
  keyTimes.clear();
}

function pinned(key, name, value, now = Date.now()) {
  let entry = pins.get(key);
  if (!entry || now - entry.at > PIN_TTL_MS) entry = { values: {} };
  pins.delete(key);
  entry.at = now;
  entry.values[name] ??= value;
  pins.set(key, entry);
  while (pins.size > PIN_MAX) pins.delete(pins.keys().next().value);
  return entry.values[name];
}

// Whether outputs may be cut to the size that relies on read_blob. An MCP server that connects late must not re-trim
// outputs the provider already cached. If the tool goes away, the larger size applies at once, so nothing is lost.
export function readBlobUsable(body, headers, available) {
  return pinned(conversationKey(body, headers), "readBlob", available) && available;
}

// Text only, so a moved cache marker or a string turned into a text block keeps the same key.
function contentKey(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (typeof part?.text === "string") return part.text;
      return JSON.stringify(part, (name, value) => (name === "cache_control" ? undefined : value));
    })
    .join("");
}

function openingContent(body) {
  const history = Array.isArray(body?.messages) ? body.messages : body?.input;
  return typeof history === "string" ? history : (Array.isArray(history) ? history : []).find((item) => item?.role === "user")?.content;
}

function sessionSignal(body, headers) {
  return body?.prompt_cache_key || body?.session_id || headers["x-claude-code-session-id"]
    || headers.session_id || headers["session-id"] || headers["x-session-id"] || body?.metadata?.user_id || "";
}

// One id per conversation: the client's own session id when it sends one, plus the opening user message, which
// every later turn repeats. System prompts are left out because some carry the date or time.
export function conversationKey(body, headers = {}) {
  return crypto.createHash("sha256").update(JSON.stringify([String(sessionSignal(body, headers)), contentKey(openingContent(body))])).digest("hex").slice(0, 32);
}

// With neither a session id nor a user message, unrelated conversations would share one key.
export function hasConversationAnchor(body, headers = {}) {
  return Boolean(sessionSignal(body, headers)) || openingContent(body) != null;
}

const GPT_APPENDS_INSTRUCTIONS = /^(?:openai\/)?gpt-6\.[23](?!\d)/i;

// GPT-6.2 and 6.3 place top-level `instructions` after `input`, outside the cached prefix. Returns `body` itself
// when nothing changes.
export function promoteInstructions(body) {
  if (!GPT_APPENDS_INSTRUCTIONS.test(String(body?.model || ""))) return body;
  if (typeof body.instructions !== "string" || !body.instructions || !Array.isArray(body.input)) return body;
  // With server-side history, a message in `input` is stored and would pile up once per turn.
  if (body.previous_response_id != null || body.conversation != null) return body;
  const { instructions, input, ...rest } = body;
  return { ...rest, input: [{ role: "developer", content: instructions }, ...input] };
}

// The passthrough side of booster 1. Returns the bytes to send, or null to leave the request as it is.
export function promotePassthroughInstructions(text, body, headers, settings) {
  const flags = boosterSettings(settings);
  const enabled = flags.promoteGpt62Instructions && flags.promoteGpt62InstructionsPassthrough;
  if (!pinned(conversationKey(body, headers), "promote", enabled)) return null;
  const next = promoteInstructions(body);
  // Writing the body out again would corrupt integers that do not fit a double.
  if (next === body || jsonUnsafeToRewrite(text, body)) return null;
  return { body: next, payload: JSON.stringify(next) };
}

// The passthrough side of prompt_cache_key injection. Returns the bytes to send, or null to leave the request as it is.
export function injectPassthroughCacheKey(text, body, headers, settings) {
  if (body.prompt_cache_key != null || !hasConversationAnchor(body, headers)) return null;
  // With server-side history the opening message differs every turn, so no key would stay the same.
  if (body.previous_response_id != null || body.conversation != null) return null;
  const key = conversationKey(body, headers);
  if (!pinned(key, "cacheKeyPassthrough", boosterSettings(settings).injectPromptCacheKeyPassthrough)) return null;
  if (jsonUnsafeToRewrite(text, body)) return null;
  const next = { ...body, prompt_cache_key: `sr-${key}` };
  return { body: next, payload: JSON.stringify(next) };
}

// OpenAI spills a prefix and key to more machines above about this many requests a minute, which misses the cache.
export const CACHE_KEY_RPM_LIMIT = 15;
const RPM_WINDOW_MS = 60 * 1000;
const RPM_SAMPLES_MAX = 1000;
const keyTimes = new Map();

// Counts one request for a key and returns how many it has had in the last minute.
export function trackCacheKeyRequest(cacheKey, now = Date.now()) {
  const id = crypto.createHash("sha256").update(String(cacheKey)).digest("hex");
  const times = (keyTimes.get(id) || []).filter((at) => now - at < RPM_WINDOW_MS);
  times.push(now);
  if (times.length > RPM_SAMPLES_MAX) times.shift();
  keyTimes.delete(id);
  keyTimes.set(id, times);
  while (keyTimes.size > PIN_MAX) keyTimes.delete(keyTimes.keys().next().value);
  return times.length;
}

// Sorts by name. Deferred tools only trade places with each other, because they are outside the cached prefix and
// cannot carry a marker. A cache_control marker stays at its position, so it still covers the same number of tools.
export function sortTools(tools) {
  const marks = tools.map((tool) => tool?.cache_control);
  const deferred = (tool) => tool?.defer_loading === true;
  const loaded = tools.filter((tool) => !deferred(tool)).sort(compareToolNames);
  const later = tools.filter(deferred).sort(compareToolNames);
  const sorted = tools.map((tool) => (deferred(tool) ? later : loaded).shift());
  if (sorted.every((tool, i) => tool === tools[i])) return tools;
  if (!marks.some(Boolean)) return sorted;
  return sorted.map((tool, i) => {
    const { cache_control: _moved, ...rest } = tool;
    return marks[i] ? { ...rest, cache_control: marks[i] } : rest;
  });
}

export function stabilizeToolOrder(body, key, settings) {
  const apply = pinned(key, "sortTools", boosterSettings(settings).stabilizeToolOrder);
  if (!apply || !Array.isArray(body.tools)) return body;
  const tools = sortTools(body.tools);
  return tools === body.tools ? body : { ...body, tools };
}

export function hasCacheControl(value) {
  if (Array.isArray(value)) return value.some(hasCacheControl);
  if (!value || typeof value !== "object") return false;
  return Object.hasOwn(value, "cache_control") || Object.values(value).some(hasCacheControl);
}

function isClaudeCode(headers) {
  return /claude-(cli|code)/i.test(String(headers["user-agent"] || ""))
    || headers["x-app"] === "cli"
    || Object.keys(headers).some((name) => name.startsWith("x-claude-code-"));
}

// Whether an API-key /v1/messages request should get automatic caching. `body` is what the client sent.
export function wantsAutoCache(body, headers, key, settings, estimatedTokens) {
  if (isClaudeCode(headers)) return false;
  // A client that places its own markers manages its own TTLs for the whole conversation.
  if (hasCacheControl(body)) {
    pinned(key, "clientMarks", true);
    return false;
  }
  const enabled = pinned(key, "autoCache", boosterSettings(settings).anthropicAutoCache);
  return enabled && !pinned(key, "clientMarks", false) && estimatedTokens >= MIN_AUTO_CACHE_TOKENS;
}

// A stateless screenshot planner: one user message with an image, a system prompt, no history and no tools. The next
// call replaces everything but the system prompt, so a breakpoint at the end would be written and never read. One on
// the system prompt pays only if another call follows within the cache lifetime, which a single request cannot show.
export function isOneShotScreenshot(body) {
  const [only] = Array.isArray(body?.messages) && body.messages.length === 1 ? body.messages : [];
  return Boolean(body?.system) && !body.tools?.length && only?.role === "user" && Array.isArray(only.content)
    && only.content.some((block) => block?.type === "image");
}

// The routed body with the automatic breakpoint at its end, or with one on its system message only.
function withAutoCache(body, atSystem) {
  const marker = { type: "ephemeral" };
  const at = atSystem ? (body.messages || []).findIndex((message) => message?.role === "system") : -1;
  if (at < 0) return atSystem ? body : { ...body, cache_control: marker };
  const { content } = body.messages[at];
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  const marked = blocks.map((block, i) => (i === blocks.length - 1 ? { ...block, cache_control: marker } : block));
  return { ...body, messages: body.messages.map((message, i) => (i === at ? { ...message, content: marked } : message)) };
}

function takesCacheControl(provider) {
  if (provider.explicitCacheControl === false) return false;
  if (provider.dialect === "anthropic") return true;
  return isOpenRouterUrl(provider.baseUrl) && /(^|\/)claude|^anthropic\//i.test(String(provider.model || ""));
}

// What to send OpenRouter as `session_id`: the client's own when it sent one, else an id for this agent session.
export function sessionPinFor(body, headers = {}) {
  const client = body?.session_id || headers["x-session-id"];
  const runtime = runtimeSessionId(headers, body);
  return { client: typeof client === "string" ? client : "", agent: laneSessionId(headers, body), ...(runtime ? { runtime } : {}) };
}

// Adds the per-provider fields to a routed request. Returns the body to send and the names of the boosters used.
export function boostForProvider(body, provider, { key, autoCache, oneShot, settings, responses, session }) {
  let next = body;
  const applied = [];
  const blocked = (field) => (provider.stripFields || []).includes(field) || provider.extraBody?.[field] !== undefined;
  // Optimizer breakpoints count against Anthropic's limit of four, so nothing is added next to them.
  if (autoCache && takesCacheControl(provider) && !blocked("cache_control") && !hasCacheControl(next)) {
    const marked = withAutoCache(next, oneShot);
    if (marked !== next) applied.push("anthropicAutoCache");
    next = marked;
  }
  const openai = provider.dialect !== "anthropic" && provider.dialect !== "gemini";
  if (openai && isOpenRouterUrl(provider.baseUrl) && !blocked("session_id") && !next.session_id) {
    // Format conversion drops the client's own id, so put it back rather than replace it.
    if (session?.client) next = { ...next, session_id: session.client };
    else if (pinned(key, "sessionPin", boosterSettings(settings).openrouterSessionPin)) {
      next = { ...next, session_id: session?.runtime || `sr-${session?.agent || key}` };
      applied.push("openrouterSessionPin");
    }
  }
  // `responses` is set for /v1/responses, whose conversion to chat drops the client's own prompt_cache_key.
  if (responses && provider.dialect === "openai" && isOpenAIUrl(provider.baseUrl) && !blocked("prompt_cache_key") && !next.prompt_cache_key) {
    if (responses.clientKey) next = { ...next, prompt_cache_key: responses.clientKey };
    else if (responses.anchored && pinned(key, "cacheKey", boosterSettings(settings).injectPromptCacheKey)) {
      next = { ...next, prompt_cache_key: `sr-${key}` };
      applied.push("injectPromptCacheKey");
    }
  }
  return { body: next, applied };
}
