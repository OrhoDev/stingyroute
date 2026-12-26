// Computer-use and browser loop optimization (settings.computerUse). Works on the client's own request body in the
// Anthropic Messages, Chat Completions and Responses formats. Only tool results of computer and browser tools are
// touched. Tool definitions, tool call ids, headers and every other block are left as they came.
//
// Clients resend the whole history, so each rewrite has to be repeated with the same bytes on later turns. The dedup
// and DOM rewrites depend only on the history up to that block. Pruning is decided at a cold boundary and then
// replayed by tool call id. Lane state is in memory and bounded.
import fs from "node:fs";
import path from "node:path";
import { laneKey } from "./affinity.js";
import { laneFor, noteStop } from "./agent-guard.js";
import { carriesSafeguards, guardedReason } from "./auto-mode.js";
import { writeBlob, spillMarker } from "./blobs.js";
import { DEFAULT_COMPUTER_USE } from "./computer-use-config.js";
import { filterDomText } from "./dom-filter.js";
import { imageCacheKey, imageSourceFromPart, isInlineImageSource, sha256Hex } from "./image-cache.js";
import { compactionMarker } from "./loop-guard.js";
import { sliceText } from "./prefix-diet.js";
import { redactSecrets } from "./redact.js";

export const LANE_MAX = 500;
const PRUNED_MAX = 1000;
const DOM_MIN_CHARS = 2000;
const DOM_MIN_SAVING = 0.1;
const NO_READ_BLOB_MAX_CHARS = 48000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const BROWSER_TOOL = /(?:^|__|\.)computer(?:_use)?$|computer[_-]use|browser|screenshot|playwright|puppeteer|chrome|devtools/i;
const RESULT_ITEMS = new Set(["function_call_output", "custom_tool_call_output", "computer_call_output"]);
const CALL_ITEMS = new Set(["function_call", "custom_tool_call", "computer_call"]);
// OpenAI's code-execution computer use harness. Only their images count, their text is never filtered.
const EXEC_TOOL = /^exec_(?:js|py)$/;
const WAIT_TOOL = /(?:^|_)wait(?:_for)?$/i;
const LOOK_ACTION = /screenshot|snapshot|zoom/i;
const CHAIN_MAX = 2000;

const lanes = new Map();
// Loop state of a stored chain, by the id of the response or conversation the next request will name.
const chains = new Map();

export function resetComputerUse() {
  lanes.clear();
  chains.clear();
}

export function computerUseLanes() {
  return lanes.size;
}

const configOf = (settings) => ({ ...DEFAULT_COMPUTER_USE, ...settings?.computerUse });

function argsOf(raw) {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw)) || {};
  } catch {
    return {};
  }
}

// What a Responses output or input item says about the call it makes.
function responsesCall(item) {
  if (item.type !== "computer_call") return { name: String(item.name || ""), args: argsOf(item.arguments ?? item.input) };
  // GA computer calls carry a batch in `actions`, the preview carried one `action`.
  const actions = Array.isArray(item.actions) ? item.actions : item.action ? [item.action] : [];
  return { name: "computer", args: { action: actions.map((action) => action?.type).join(","), actions } };
}

const hasInputImage = (output) => Array.isArray(output) && output.some((part) => part?.type === "input_image");

// The tool results and typed user messages of a request, in history order. `set` writes new content back into a copy.
// `known` holds calls made by an earlier response that the request itself does not repeat.
function readHistory(body, known) {
  const responses = !Array.isArray(body?.messages);
  const list = responses ? body?.input : body.messages;
  const events = [];
  // `input` as a plain string is a typed message.
  if (responses && typeof list === "string") events.push({ type: "user" });
  if (!Array.isArray(list)) return { events, list: [], responses };
  const calls = new Map(known);
  let turn = 0;
  let copy = null;
  const edit = (index, change) => {
    copy ||= [...list];
    copy[index] = change(copy[index]);
  };
  const result = (callId, content, set, fallback = "") => {
    const call = calls.get(callId) || { name: fallback, args: {} };
    events.push({ type: "result", callId: String(callId || ""), name: call.name, args: call.args, toolset: call.toolset || "", turn: call.turn ?? turn, content, set });
  };

  list.forEach((item, index) => {
    if (responses) {
      if (CALL_ITEMS.has(item?.type)) {
        turn += 1;
        calls.set(item.call_id, { ...responsesCall(item), turn });
      } else if (RESULT_ITEMS.has(item?.type)) {
        // A computer_call_output must stay a screenshot, so it is only read, never rewritten.
        const frozen = item.type === "computer_call_output";
        // With `previous_response_id` the call itself is not in the request, so name the result by what it is.
        const fallback = frozen ? "computer" : hasInputImage(item.output) ? "screenshot" : "";
        result(item.call_id, frozen ? [item.output] : item.output, frozen ? null : (output) => edit(index, (old) => ({ ...old, output })), fallback);
      } else if (item?.role === "user") events.push({ type: "user" });
      return;
    }
    if (item?.role === "assistant") {
      turn += 1;
      for (const call of item.tool_calls || []) calls.set(call.id, { name: String(call.function?.name || ""), args: argsOf(call.function?.arguments), turn });
      if (Array.isArray(item.content)) {
        for (const block of item.content) if (block?.type === "tool_use") calls.set(block.id, { name: String(block.name || ""), args: argsOf(block.input), toolset: String(block.toolset_name || ""), turn });
      }
    } else if (item?.role === "tool") {
      result(item.tool_call_id, item.content, (content) => edit(index, (old) => ({ ...old, content })));
    } else if (item?.role === "user") {
      let results = 0;
      (Array.isArray(item.content) ? item.content : []).forEach((block, at) => {
        if (block?.type !== "tool_result") return;
        results += 1;
        result(block.tool_use_id, block.content, (content) => edit(index, (old) => ({ ...old, content: old.content.map((other, i) => (i === at ? { ...other, content } : other)) })));
      });
      if (!results) events.push({ type: "user" });
    }
  });
  return { events, list, responses, changed: () => copy };
}

// Anthropic toolset members are named for the action alone, such as `left_click`, and carry the toolset beside it.
const isBrowserCall = (event) => BROWSER_TOOL.test(event.name) || event.toolset === "computer" || event.toolset === "browser";
const isScreenCall = (event) => isBrowserCall(event) || EXEC_TOOL.test(event.name);

// Inline screenshots of one result, as { at, source, hash }.
function screenshotsIn(event) {
  if (!isScreenCall(event) || !Array.isArray(event.content)) return [];
  return event.content.flatMap((part, at) => {
    const source = imageSourceFromPart(part);
    return isInlineImageSource(source) ? [{ at, source, hash: imageCacheKey(source) }] : [];
  });
}

// Writes the blob once. The id is a hash of the content, so an existing file never needs rewriting.
function spill(text, blobDir) {
  const id = sha256Hex(text).slice(0, 16);
  return fs.existsSync(path.join(blobDir, `${id}.txt`)) ? id : writeBlob(text, blobDir);
}

// Replaces the image part with a text part, keeping a cache marker the client put on it.
function textPart(part, text, responses) {
  return { type: responses ? "input_text" : "text", text, ...(part?.cache_control ? { cache_control: part.cache_control } : {}) };
}

function filterPiece(text, cap, blobDir) {
  if (text.length < DOM_MIN_CHARS || text.includes("[truncated; blob:")) return text;
  const filtered = filterDomText(text);
  if (filtered === text || text.length - filtered.length < text.length * DOM_MIN_SAVING) return text;
  const marker = spillMarker(spill(redactSecrets(text), blobDir));
  // Cut here rather than by the size cap later, which would drop the marker that leads back to the raw tree.
  const room = cap > 0 ? cap - marker.length - 1 : filtered.length;
  return `${sliceText(filtered, Math.max(0, room))}\n${marker}`;
}

function filterContent(content, fn) {
  if (typeof content === "string") return fn(content);
  if (!Array.isArray(content)) return content;
  let changed = false;
  const next = content.map((part) => {
    if (typeof part?.text !== "string") return part;
    const text = fn(part.text);
    if (text === part.text) return part;
    changed = true;
    return { ...part, text };
  });
  return changed ? next : content;
}

const hasReadBlob = (tools) => Array.isArray(tools) && tools.some((tool) => /(^|__|\.)read_blob$/.test(String(tool?.name || tool?.function?.name || "")) || hasReadBlob(tool?.tools));

function laneState(body, headers, config, settings) {
  const key = laneFor(headers, body)?.key || laneKey(body, headers);
  let state = lanes.get(key);
  if (state) lanes.delete(key);
  else {
    const max = Number(settings?.singleToolMaxChars ?? 12000);
    // Fixed for the life of the lane, so editing settings does not rewrite a cached prefix.
    state = {
      dedup: config.dedupScreenshots,
      dom: config.filterDom,
      cap: max > 0 && !hasReadBlob(body.tools) ? Math.max(max, NO_READ_BLOB_MAX_CHARS) : max,
      off: false,
      lastAt: 0,
      length: 0,
      marker: null,
      pruned: new Set(),
    };
  }
  lanes.set(key, state);
  while (lanes.size > LANE_MAX) lanes.delete(lanes.keys().next().value);
  return state;
}

// How long this request's provider cache may still be warm. Errs long: a late prune costs nothing.
export function coldAfter(body, settings) {
  const config = configOf(settings);
  if (config.coldAfterMs != null) return config.coldAfterMs;
  const anthropic = Array.isArray(body?.messages) && /claude/i.test(String(body.model || ""));
  let ttl = anthropic ? 5 * MINUTE : HOUR;
  if (body?.prompt_cache_retention === "24h") ttl = 24 * HOUR;
  else if (anthropic && /"ttl":\s*"1h"/.test(JSON.stringify([body.system, body.messages, body.tools, body.cache_control]))) ttl = HOUR;
  const warm = settings?.cacheKeepWarm;
  // Keep-warm pings hold the cache while the client is idle, and may promote it to the 1h TTL.
  if (warm?.enabled === true || warm?.subscription === true) ttl = Math.max(ttl, HOUR) + (warm.intervalMs ?? 270000) * (warm.maxPings ?? 11);
  return ttl + MINUTE;
}

// Screenshots in order, each marked with the earlier one it repeats.
function frames(events) {
  const out = [];
  let previous = null;
  for (const event of events) {
    if (event.type !== "result") continue;
    for (const shot of screenshotsIn(event)) {
      const same = previous?.hash === shot.hash ? previous : null;
      const frame = { ...shot, event, id: `${event.callId}:${shot.hash.slice(0, 16)}`, origin: same ? same.origin : null };
      frame.origin ||= frame;
      out.push(frame);
      previous = frame;
    }
  }
  return out;
}

/**
 * Returns the body to send on, or `body` itself when nothing changes. Requests carrying `safeguards` or
 * `fallback_check` are never touched, and a conversation that has sent `safeguards` stays untouched.
 */
export function applyComputerUse(body, { headers = {}, settings = {}, blobDir, now = Date.now() } = {}) {
  if (!body || typeof body !== "object" || !blobDir) return body;
  const config = configOf(settings);
  const state = laneState(body, headers, config, settings);
  if (carriesSafeguards(body)) state.off = true;
  if (guardedReason(body) || state.off) return body;
  const idle = state.lastAt ? now - state.lastAt : 0;
  state.lastAt = now;

  const history = readHistory(body);
  const shots = frames(history.events);
  const marker = compactionMarker(history.list) || history.list.findLast?.((item) => item?.type === "compaction")?.encrypted_content?.slice(-64) || null;
  // A new summary in a shorter history means the cached prefix is being replaced anyway.
  const compacted = state.length > history.list.length && marker !== null && marker !== state.marker;
  if (shots.length || marker) {
    state.length = history.list.length;
    state.marker = marker;
  }
  // Removing an image before a preserved thinking block makes Anthropic reject the request, so nothing new is pruned
  // there. What was pruned before any thinking existed is still replayed, since later thinking was made against it.
  if (config.keepScreenshots != null && !preservesThinking(body) && (compacted || idle > coldAfter(body, settings))) {
    const originals = shots.filter((shot) => shot.origin === shot);
    const old = new Set(originals.slice(0, -config.keepScreenshots));
    for (const shot of shots) {
      // Repeats of an old screen go with it, so no "same as turn N" stub is left pointing at a pruned image.
      if (shot.event.set && old.has(shot.origin)) state.pruned.add(shot.id);
    }
    while (state.pruned.size > PRUNED_MAX) state.pruned.delete(state.pruned.values().next().value);
  }

  const byEvent = new Map();
  // The first image of each run of equal screens that is still sent. Only that one may be referred to.
  const shown = new Map();
  for (const shot of shots) {
    let label = "";
    const anchor = shown.get(shot.origin);
    if (shot.event.set && state.pruned.has(shot.id)) label = `old screenshot pruned, turn ${shot.event.turn}`;
    else if (state.dedup && shot.event.set && anchor) label = `unchanged screenshot, same as turn ${anchor.event.turn}`;
    else if (!anchor) shown.set(shot.origin, shot);
    if (!label) continue;
    if (!byEvent.has(shot.event)) byEvent.set(shot.event, new Map());
    byEvent.get(shot.event).set(shot.at, { label, source: shot.source });
  }

  for (const event of history.events) {
    if (event.type !== "result" || !event.set || !isScreenCall(event)) continue;
    try {
      let content = event.content;
      const edits = byEvent.get(event);
      if (edits) {
        content = content.map((part, at) => {
          const hit = edits.get(at);
          return hit ? textPart(part, `[${hit.label}, blob:${spill(hit.source, blobDir)}]`, history.responses) : part;
        });
      }
      if (state.dom && isBrowserCall(event)) content = filterContent(content, (text) => filterPiece(text, state.cap, blobDir));
      if (content !== event.content) event.set(content);
    } catch {
      // A full disk must not fail the turn. The result goes out as it came.
    }
  }

  const changed = history.changed?.();
  if (!changed) return body;
  return { ...body, [history.responses ? "input" : "messages"]: changed };
}

function preservesThinking(body) {
  if (!Array.isArray(body?.messages)) return false;
  const type = body.thinking?.type;
  if (type === "enabled" || type === "adaptive") return true;
  return body.messages.some((message) => message?.role === "assistant" && Array.isArray(message.content)
    && message.content.some((block) => block?.type === "thinking" || block?.type === "redacted_thinking"));
}

function actionOf(event) {
  const action = typeof event.args?.action === "string" ? event.args.action : "";
  return { key: `${event.name}:${JSON.stringify(event.args)}`, pointer: /click|scroll/i.test(action || event.name) };
}

// A pause the agent asked for. A batch that also clicks or types is not one.
function isWait(event) {
  const actions = event.args?.actions;
  if (Array.isArray(actions)) {
    const types = actions.map((action) => action?.type);
    return types.includes("wait") && types.every((type) => type === "wait" || type === "screenshot");
  }
  return event.args?.action === "wait" || WAIT_TOOL.test(event.name);
}

// Only looks at the screen.
function isLook(event) {
  const actions = event.args?.actions;
  if (Array.isArray(actions)) return actions.every((action) => action?.type === "screenshot");
  return LOOK_ACTION.test(typeof event.args?.action === "string" ? event.args.action : event.name);
}

const NO_FRAMES = Object.freeze({ frames: [], pending: null, waited: false, acted: false });

// Screenshots since the last typed message or other tool, each with the action that led to it. A screen that stayed
// the same through an intentional wait is left out. `from` carries on from an earlier request of the same chain.
function loopFrames(events, from = NO_FRAMES) {
  let { pending, waited, acted } = from;
  let frames = [...from.frames];
  for (const event of events) {
    if (event.type !== "result" || !isScreenCall(event)) {
      frames = [];
      pending = null;
      waited = acted = false;
      continue;
    }
    if (isWait(event)) waited = true;
    else if (!isLook(event)) acted = true;
    const action = actionOf(event);
    if (action.pointer) pending = action;
    const shot = screenshotsIn(event).at(-1);
    if (!shot) continue;
    if (!(waited && !acted && frames.at(-1)?.hash === shot.hash)) frames.push({ hash: shot.hash, ...(pending || action) });
    pending = null;
    waited = acted = false;
  }
  return { frames, pending, waited, acted };
}

function loopReason(frames, threshold) {
  const recent = frames.slice(-threshold);
  if (recent.length < threshold) return "";
  if (recent.every((frame) => frame.hash === recent[0].hash)) return `the screen was identical ${threshold} times in a row`;
  // Ping-pong, such as scrolling down and up again. Two steps each way at least.
  const pingPong = threshold >= 4 && recent.every((frame, i) => frame.pointer && (i < 2 || (frame.hash === recent[i - 2].hash && frame.key === recent[i - 2].key)));
  return pingPong ? `its last ${threshold} clicks or scrolls only went back and forth between the same two screens` : "";
}

// The stop to answer with, or null. Read from the history itself, so it clears when the user says something new,
// and only the conversation that is looping is stopped.
export function checkVisualLoop(body, { headers = {}, settings = {}, now = Date.now() } = {}) {
  const threshold = configOf(settings).frameLoopThreshold;
  if (!threshold || !body || typeof body !== "object" || guardedReason(body)) return null;
  const reason = loopReason(loopFrames(readHistory(body).events).frames, threshold);
  return reason ? visualStop(reason, headers, body, now) : null;
}

function visualStop(reason, headers, body, now) {
  return noteStop(laneFor(headers, body), {
    kind: "visual_loop",
    message: `StingyRoute stopped this agent: ${reason}. Other agents are not affected. Check the screen, then send a new message.`,
  }, now);
}

// The stored history a Responses request continues, or "". `conversation` is an id or an object holding one.
export function storedChainKey(body) {
  if (body?.previous_response_id != null) return String(body.previous_response_id);
  const id = body?.conversation?.id ?? body?.conversation;
  return typeof id === "string" && id ? `conversation:${id}` : "";
}

/**
 * The loop breaker for requests forwarded natively, where a `previous_response_id` request holds only the newest
 * results. Returns null when off, else { stop, remember(responseId, output) }. Nothing in the request is changed.
 */
export function checkChainLoop(body, { headers = {}, settings = {}, now = Date.now() } = {}) {
  const threshold = configOf(settings).frameLoopThreshold;
  if (!threshold || !body || typeof body !== "object" || guardedReason(body)) return null;
  const key = storedChainKey(body);
  const before = chains.get(key);
  const next = loopFrames(readHistory(body, before?.calls).events, before);
  next.frames = next.frames.slice(-threshold);
  const reason = loopReason(next.frames, threshold);
  return {
    stop: reason ? visualStop(reason, headers, body, now) : null,
    remember(responseId, output) {
      if (typeof responseId !== "string" || !responseId) return;
      const calls = new Map();
      for (const item of output || []) if (CALL_ITEMS.has(item?.type)) calls.set(item.call_id, responsesCall(item));
      // A conversation keeps its id from turn to turn, so its state is replaced.
      for (const id of new Set([responseId, ...(key.startsWith("conversation:") ? [key] : [])])) {
        chains.delete(id);
        chains.set(id, { ...next, calls });
      }
      while (chains.size > CHAIN_MAX) chains.delete(chains.keys().next().value);
    },
  };
}
