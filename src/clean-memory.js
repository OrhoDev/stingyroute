import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { atomicWriteFile, restrictFile } from "./config.js";
import { redactSecrets } from "./optimizer.js";

const PROTECTED_HEADING = /^(?:#{1,6}\s+)?(?:Rules|Hard Rules|Security|SOUL)\b/i;
const DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;
const IMMUTABLE_OPEN = /<!--\s*immutable\s*-->/i;
const IMMUTABLE_CLOSE = /<!--\s*\/immutable\s*-->/i;

function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

function normalizeBullet(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[`*_>#-]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(text) {
  return new Set(normalizeBullet(text).split(" ").filter(Boolean));
}

export function jaccard(a, b) {
  const left = tokensOf(a);
  const right = tokensOf(b);
  if (!left.size && !right.size) return 1;
  let inter = 0;
  for (const token of left) if (right.has(token)) inter += 1;
  return inter / (left.size + right.size - inter);
}

function headingLevel(line) {
  const match = String(line).match(/^(#{1,6})\s+\S/);
  return match ? match[1].length : 0;
}

function fenceKind(line) {
  const match = String(line).match(/^\s*(```|~~~)/);
  return match ? match[1] : "";
}

function fencedLineMask(lines) {
  const inside = new Array(lines.length).fill(false);
  let index = 0;
  while (index < lines.length) {
    const open = fenceKind(lines[index]);
    if (!open) {
      index += 1;
      continue;
    }
    let close = -1;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (fenceKind(lines[cursor]) === open) {
        close = cursor;
        break;
      }
    }
    // An unclosed opener is ordinary text so a later heading is still visible.
    if (close === -1) {
      index += 1;
      continue;
    }
    for (let cursor = index; cursor <= close; cursor += 1) inside[cursor] = true;
    index = close + 1;
  }
  return inside;
}

export function parseMemoryFile(text) {
  const lines = String(text || "").split(/\r?\n/);
  const protectedLines = new Set();
  let immutable = false;
  let protectedHeading = 0;
  const fenced = fencedLineMask(lines);

  lines.forEach((line, index) => {
    if (!fenced[index]) {
      if (IMMUTABLE_OPEN.test(line)) immutable = true;
      const level = headingLevel(line);
      if (level) {
        if (PROTECTED_HEADING.test(line.replace(/^#+\s+/, "")) || PROTECTED_HEADING.test(line)) {
          protectedHeading = level;
        } else if (protectedHeading && level <= protectedHeading) {
          protectedHeading = 0;
        }
      }
    }
    if (immutable || protectedHeading) protectedLines.add(index);
    if (!fenced[index] && IMMUTABLE_CLOSE.test(line)) immutable = false;
  });

  const entries = [];
  let current = null;
  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };
  lines.forEach((line, index) => {
    const bullet = line.match(/^(\s*[-*+]|\s*\d+\.)\s+(.*)$/);
    if (bullet) {
      flush();
      current = {
        start: index,
        end: index,
        text: bullet[2],
        lines: [line],
        protected: protectedLines.has(index),
      };
      return;
    }
    if (current && (/^\s+\S/.test(line) || line.startsWith("```") || current.lines.some((item) => item.includes("```")))) {
      current.end = index;
      current.lines.push(line);
      current.text += `\n${line}`;
      if (protectedLines.has(index)) current.protected = true;
      return;
    }
    flush();
  });
  flush();

  return { lines, entries, protectedLines };
}

function daysOld(dateText, now) {
  const then = Date.parse(`${dateText}T00:00:00Z`);
  if (Number.isNaN(then)) return 0;
  return Math.floor((now.getTime() - then) / 86400000);
}

export function auditMemoryText(text, options = {}) {
  const now = options.now || new Date();
  const staleDays = Number(options.staleDays ?? 30);
  const parsed = parseMemoryFile(text);
  const findings = [];
  const totalTokens = estimateTokensFromText(text);

  findings.push({
    line: 1,
    reason: "static-weight",
    tokens: totalTokens,
    detail: `re-sent every turn -> ~${totalTokens * 100} tokens per 100-turn session`,
    saved: 0,
    protected: false,
  });

  const seen = new Map();
  parsed.entries.forEach((entry, index) => {
    const line = entry.start + 1;
    const normalized = normalizeBullet(entry.text);
    if (seen.has(normalized)) {
      findings.push({
        line,
        reason: "exact-duplicate",
        tokens: estimateTokensFromText(entry.text),
        detail: `duplicate of line ${seen.get(normalized)}`,
        saved: entry.protected ? 0 : estimateTokensFromText(entry.text),
        protected: entry.protected,
      });
    } else {
      seen.set(normalized, line);
    }

    for (let prev = 0; prev < index; prev += 1) {
      const other = parsed.entries[prev];
      if (normalizeBullet(other.text) === normalized) continue;
      const score = jaccard(other.text, entry.text);
      if (score >= 0.78) {
        findings.push({
          line,
          reason: "near-duplicate",
          tokens: estimateTokensFromText(entry.text),
          detail: `Jaccard ${score.toFixed(2)} vs line ${other.start + 1}`,
          saved: entry.protected ? 0 : Math.ceil(estimateTokensFromText(entry.text) * 0.5),
          protected: entry.protected,
        });
        break;
      }
    }

    const date = entry.text.match(DATE_RE);
    if (date && daysOld(date[1], now) > staleDays) {
      findings.push({
        line,
        reason: "stale-date",
        tokens: estimateTokensFromText(entry.text),
        detail: `${date[1]} is older than ${staleDays} days`,
        saved: 0,
        protected: entry.protected,
      });
    }

    if (entry.lines.length > 40) {
      findings.push({
        line,
        reason: "oversized-block",
        tokens: estimateTokensFromText(entry.text),
        detail: `${entry.lines.length} lines in one entry`,
        saved: 0,
        protected: entry.protected,
      });
    }
  });

  return {
    totalTokens,
    findings,
    protectedCount: parsed.protectedLines.size,
    mutableText: parsed.lines.filter((_, index) => !parsed.protectedLines.has(index)).join("\n"),
    parsed,
  };
}

export function formatAuditReport(file, audit) {
  const lines = [
    `clean-memory audit: ${file}`,
    `tokens: ${audit.totalTokens} (re-sent every turn -> ~${audit.totalTokens * 100} tokens per 100-turn session)`,
    `protected lines: ${audit.protectedCount}`,
  ];
  for (const finding of audit.findings) {
    if (finding.reason === "static-weight") continue;
    const flag = finding.protected ? " PROTECTED" : "";
    lines.push(`L${finding.line} ${finding.reason}${flag}: ${finding.detail} (~${finding.tokens} tokens, save ~${finding.saved})`);
  }
  if (lines.length === 3) lines.push("no duplicate, stale, or oversized findings");
  if (audit.skippedSecrets) lines.push(`sections left unchanged because they contain secrets: ${audit.skippedSecrets}`);
  return lines.join("\n");
}

function mergeReplyText(reply) {
  if (reply && typeof reply === "object") {
    const finish = reply.finish_reason ?? reply.choices?.[0]?.finish_reason;
    if (finish !== "stop") throw new Error("clean-memory merge requires finish_reason stop");
    const content = typeof reply.content === "string" ? reply.content : reply.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : "";
  }
  return String(reply);
}

function unifiedDiff(before, after, file) {
  const left = String(before).split(/\r?\n/);
  const right = String(after).split(/\r?\n/);
  const out = [`--- ${file}`, `+++ ${file}`];
  const max = Math.max(left.length, right.length);
  for (let i = 0; i < max; i += 1) {
    if (left[i] === right[i]) continue;
    if (left[i] != null) out.push(`-${left[i]}`);
    if (right[i] != null) out.push(`+${right[i]}`);
  }
  return out.join("\n");
}

function mutableSections(parsed) {
  const chunks = [];
  let current = [];
  parsed.lines.forEach((line, index) => {
    if (parsed.protectedLines.has(index)) {
      if (current.length) chunks.push(current.join("\n"));
      current = [];
      return;
    }
    current.push(line);
  });
  if (current.length) chunks.push(current.join("\n"));
  return chunks.filter((chunk) => chunk.trim());
}

function rebuildWithMutable(parsed, rewrittenChunks) {
  const chunks = [...rewrittenChunks];
  const out = [];
  let buffer = [];
  const flush = () => {
    if (!buffer.length) return;
    if (!buffer.join("\n").trim()) {
      out.push(...buffer);
      buffer = [];
      return;
    }
    const next = chunks.shift();
    out.push(...String(next ?? buffer.join("\n")).split(/\r?\n/));
    buffer = [];
  };
  parsed.lines.forEach((line, index) => {
    if (parsed.protectedLines.has(index)) {
      flush();
      out.push(line);
      return;
    }
    buffer.push(line);
  });
  flush();
  return out.join("\n");
}

async function defaultAsk(question) {
  const rl = readline.createInterface({ input, output });
  try {
    return String(await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

export async function runCleanMemory(options = {}) {
  const file = options.file;
  if (!file) throw new Error("clean-memory requires a file path");
  const abs = path.resolve(file);
  const original = fs.readFileSync(abs, "utf8");
  const audit = auditMemoryText(original, { staleDays: options.staleDays, now: options.now });
  const report = formatAuditReport(abs, audit);
  const result = { report, audit, wrote: false, backup: null, diff: "" };

  if (!options.merge) {
    if (options.apply) {
      // Audit-only apply still requires an explicit write flag, but there is nothing to rewrite.
    }
    return result;
  }

  if (typeof options.mergeFn !== "function") throw new Error("merge requires a configured model caller");
  const mutable = mutableSections(audit.parsed);
  const rewritten = [];
  let skippedSecrets = 0;
  for (const chunk of mutable) {
    // A provider that may log or train only sees redacted text, so its rewrite would
    // replace the real secret with the marker. Leave such sections untouched.
    if (redactSecrets(chunk) !== chunk) {
      rewritten.push(chunk);
      skippedSecrets += 1;
      continue;
    }
    const reply = mergeReplyText(await options.mergeFn(chunk, { allowPaid: Boolean(options.allowPaid), profile: options.profile || "auto" }));
    rewritten.push(reply.includes("[REDACTED_SECRET]") ? chunk : reply);
  }
  result.skippedSecrets = skippedSecrets;
  if (skippedSecrets) result.report = formatAuditReport(abs, { ...audit, skippedSecrets });
  const nextText = rebuildWithMutable(audit.parsed, rewritten);
  result.diff = unifiedDiff(original, nextText, abs);
  result.nextText = nextText;

  if (!options.apply || options.dryRun) return result;
  if (!options.yes) {
    // Show what would change before asking, so nobody approves an unseen rewrite.
    if (typeof options.print === "function") {
      options.print(report);
      if (result.diff) {
        options.print("");
        options.print(result.diff);
      }
      result.shown = true;
    }
    const ask = options.ask || defaultAsk;
    const answer = String(await ask("Apply changes? [y/N] ")).toLowerCase();
    if (answer !== "y" && answer !== "yes") return result;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = `${abs}.bak.${stamp}`;
  fs.copyFileSync(abs, backup);
  restrictFile(backup);
  atomicWriteFile(abs, nextText.endsWith("\n") ? nextText : `${nextText}\n`);
  result.wrote = true;
  result.backup = backup;
  return result;
}
