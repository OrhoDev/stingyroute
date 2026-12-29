// Unchanged re-read tracking for the Claude Code hook. Only hashes and sizes are stored.
import fs from "node:fs";
import crypto from "node:crypto";

export const REREAD_MIN_CHARS = 1500;
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const MAX_SCAN_BYTES = 20 * 1024 * 1024;
const COMPACTED = /"compact_boundary"|"isCompactSummary"\s*:\s*true/;

function digest(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16);
}

function transcriptSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

// True when the transcript shows a compaction after `from`, or cannot be checked.
function compactedSince(file, from) {
  const size = transcriptSize(file);
  if (size == null || size < from || size - from > MAX_SCAN_BYTES) return true;
  const buffer = Buffer.alloc(size - from);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    fs.readSync(fd, buffer, 0, buffer.length, from);
  } catch {
    return true;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return COMPACTED.test(buffer.toString("utf8"));
}

// Returns what is being read, or null when the response is not a plain text file read that can be referenced.
export function readTarget(payload) {
  if (String(payload?.tool_name || "") !== "Read") return null;
  const input = payload.tool_input || {};
  const response = payload.tool_response;
  const filePath = String(response?.file?.filePath || input.file_path || "");
  const content = response?.type === "text" ? response.file?.content : null;
  const sessionId = String(payload.session_id || "");
  const transcript = String(payload.transcript_path || "");
  if (!sessionId || !transcript || !filePath || typeof content !== "string" || content.length < REREAD_MIN_CHARS) return null;
  // Keyed on what was asked for, so a file that grew or shrank still replaces its old entry.
  const range = [input.offset ?? null, input.limit ?? null];
  return {
    // Subagents share the session id but have their own context, so each agent is tracked on its own.
    session: digest(JSON.stringify([sessionId, payload.agent_id || ""])),
    scope: digest(sessionId),
    key: digest(JSON.stringify([filePath, range])),
    hash: digest(content),
    filePath,
    content,
    startLine: Number(response.file.startLine ?? input.offset) || 1,
    numLines: Number(response.file.numLines) || content.split("\n").length,
    transcript,
  };
}

// The same for a screenshot. Only the latest one of a conversation is kept in mind, whatever tool took it.
export function screenTarget(payload, images) {
  const transcript = String(payload?.transcript_path || "");
  const sessionId = String(payload?.session_id || "");
  if (!sessionId || !transcript || !images.length) return null;
  return { session: digest(JSON.stringify([sessionId, payload.agent_id || ""])), scope: digest(sessionId), key: "screen", hash: digest(JSON.stringify(images)), transcript };
}

// Updates `entries` in place and returns { entries, reference }. A reference is only served once in a row:
// reading the same file yet again returns the full text, in case the earlier copy left the context.
export function observeRead(stored, target, now = Date.now()) {
  const entries = stored.filter((entry) => now - Number(entry.at || 0) <= TTL_MS);
  const index = entries.findIndex((entry) => entry.session === target.session && entry.key === target.key);
  const previous = index >= 0 ? entries.splice(index, 1)[0] : null;
  const hit = previous && previous.hash === target.hash && !previous.referenced && !compactedSince(target.transcript, previous.size);
  entries.push({
    session: target.session,
    scope: target.scope,
    key: target.key,
    hash: target.hash,
    // Keep the offset of the full copy, so a later compaction is measured from when the text was actually sent.
    size: hit ? previous.size : transcriptSize(target.transcript) ?? 0,
    referenced: Boolean(hit),
    at: now,
  });
  const reference = hit
    ? `[StingyRoute: ${target.filePath} is unchanged since your earlier Read in this conversation (lines ${target.startLine}-${target.startLine + target.numLines - 1}, sha256:${target.hash}). Use that earlier copy. If it is no longer visible, Read the file once more to get the full text.]`
    : null;
  return { entries: entries.slice(-MAX_ENTRIES), reference };
}

export function forgetRead(stored, target) {
  return stored.filter((entry) => entry.session !== target.session || entry.key !== target.key);
}

export function forgetSession(stored, sessionId) {
  const scope = digest(String(sessionId || ""));
  return stored.filter((entry) => entry.scope !== scope);
}
