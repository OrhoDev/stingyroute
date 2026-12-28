// Tells the user when a Claude Code conversation has become long, because every reply reads all of it again.
import fs from "node:fs";
import { contextOf } from "./plan-report.js";

const TAIL_BYTES = 512 * 1024;
const KEEP_MAX = 200;
// Below this, starting again after a break costs too little to mention.
const RESUME_TOKENS = 50_000;
const count = (value) => (Math.round(value / 1000) * 1000).toLocaleString("en-US");

// The size of the conversation at the last reply, from the end of the session file, or 0.
export function transcriptTokens(file) {
  let text;
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const { size } = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    text = buffer.toString("utf8");
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"usage"')) continue;
    try {
      const row = JSON.parse(line);
      if (row.type === "assistant" && !row.isSidechain && row.message?.usage && row.message.model !== "<synthetic>") return contextOf(row.message.usage) + (Number(row.message.usage.output_tokens) || 0);
    } catch {
      // The first line of the tail is usually cut in half.
    }
  }
  return 0;
}

// Says it once at the limit and again each time the size doubles. Returns { entries, message }.
export function noteLongChat(entries, { session, tokens, limit, now }) {
  const old = entries.find((entry) => entry.session === session);
  const level = tokens >= limit ? Math.floor(Math.log2(tokens / limit)) + 1 : 0;
  if (level === (old?.level || 0)) return { entries, message: "" };
  const kept = entries.filter((entry) => entry !== old);
  // Compaction makes a conversation short again, and then it may be mentioned again later.
  const next = level ? [...kept, { session, level, at: now }].slice(-KEEP_MAX) : kept;
  if (level < (old?.level || 0)) return { entries: next, message: "" };
  return {
    entries: next,
    message: `StingyRoute: this conversation is now about ${count(tokens)} tokens long, and Claude reads all of it for every reply, which uses up your plan faster. New topic? Type /clear. Same work? Type /compact, best before you take a long break.`,
  };
}

export function resumeNotice(payload) {
  const tokens = Number(payload?.context_tokens) || 0;
  if (payload?.prompt_cache_likely_expired !== true || tokens < RESUME_TOKENS) return "";
  return `StingyRoute: this conversation's cache has probably expired, so your next message sends about ${count(tokens)} tokens again in full. If you do not need the old details, /clear starts fresh.`;
}
