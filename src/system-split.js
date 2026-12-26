// An explicit Anthropic cache breakpoint at the end of the static part of the system prompt, so a changing tail
// (date, git status, environment) does not cost the whole prefix. Only the layout changes, never the text.
import crypto from "node:crypto";
import { estimateTokensFromText } from "./optimizer.js";

const MAX_BREAKPOINTS = 4;
const MIN_PREFIX_TOKENS = 1024;
const PIN_MAX = 1000;
const ATTRIBUTION = /^x-anthropic-billing-header\b/;
// A line that starts a part of the prompt that differs between turns or runs.
const VOLATILE_LINE = /^[ \t>*-]*(?:#+ *(?:environment|current context|git ?status)\b|<env>|gitStatus\b|git status:|today'?s date\b|current (?:date|time)\b|(?:working directory|cwd|timestamp|session id):)|\b20\d\d-\d\d-\d\d[T ]\d\d:\d\d/im;

const placements = new Map();

export function resetSystemSplit() {
  placements.clear();
}

export function countBreakpoints(body) {
  let count = body?.cache_control ? 1 : 0;
  const visit = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block?.cache_control) count += 1;
      if (block?.type === "tool_result") visit(block.content);
    }
  };
  visit(body?.tools);
  visit(body?.system);
  for (const message of body?.messages || []) visit(message?.content);
  return count;
}

const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");

// The text from the start of the prompt through `block`, cut at `offset` in that block.
const prefixOf = (blocks, block, offset) => JSON.stringify([...blocks.slice(0, block).map((b) => b.text), blocks[block].text.slice(0, offset)]);

// { block, offset } of the last static character, or null when nothing static leads the prompt.
function staticEnd(blocks) {
  let end = null;
  for (let index = 0; index < blocks.length; index += 1) {
    const { text } = blocks[index];
    if (index === 0 && ATTRIBUTION.test(text)) continue;
    const match = VOLATILE_LINE.exec(text);
    if (!match) {
      end = { block: index, offset: text.length };
      continue;
    }
    const lineStart = text.lastIndexOf("\n", match.index) + 1;
    if (text.slice(0, lineStart).trim()) end = { block: index, offset: lineStart };
    break;
  }
  return end;
}

function hasLaterHourTtl(body, blocks, from) {
  if (body.cache_control?.ttl === "1h") return true;
  if (blocks.slice(from).some((block) => block.cache_control?.ttl === "1h")) return true;
  return JSON.stringify(body.messages || []).includes('"ttl":"1h"');
}

// Returns `body` itself when nothing changes. `key` names the conversation lane, so a later turn places the
// breakpoint where the first one did for as long as the text before it is the same. With `splitText` false a
// marker may only go on a whole block, which is all a byte-preserving splice can express.
export function splitSystemCache(body, { key = "", splitText = true } = {}) {
  const system = body?.system;
  const blocks = typeof system === "string" ? [{ type: "text", text: system }] : system;
  if (!Array.isArray(blocks) || !blocks.length || !blocks.every((block) => block?.type === "text" && typeof block.text === "string")) return body;
  if (countBreakpoints(body) >= MAX_BREAKPOINTS) return body;

  let end = placements.get(key);
  if (!end || !blocks[end.block] || end.offset > blocks[end.block].text.length || hash(prefixOf(blocks, end.block, end.offset)) !== end.hash) {
    end = staticEnd(blocks);
    if (end) end.hash = hash(prefixOf(blocks, end.block, end.offset));
  }
  if (!end) return body;
  placements.delete(key);
  placements.set(key, end);
  while (placements.size > PIN_MAX) placements.delete(placements.keys().next().value);

  const target = blocks[end.block];
  const whole = end.offset === target.text.length;
  if (whole && target.cache_control) return body;
  if (!splitText && (!whole || typeof system === "string")) return body;
  const size = estimateTokensFromText(`${JSON.stringify(body.tools || [])}${prefixOf(blocks, end.block, end.offset)}`);
  if (size < MIN_PREFIX_TOKENS) return body;

  // A 1h marker may not follow a 5m one.
  const marker = hasLaterHourTtl(body, blocks, end.block) ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
  const marked = whole
    ? [{ ...target, cache_control: marker }]
    : [{ type: "text", text: target.text.slice(0, end.offset), cache_control: marker }, { ...target, text: target.text.slice(end.offset) }];
  return { ...body, system: [...blocks.slice(0, end.block), ...marked, ...blocks.slice(end.block + 1)] };
}
