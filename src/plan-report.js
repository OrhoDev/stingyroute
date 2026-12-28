// `stingyroute usage`: where a Claude Code plan went, read from the session files Claude Code keeps on this computer.
// Only token counts, sizes, times, tool names and folder names are used. Nothing is sent anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { replyParts } from "./pricing.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// From here on a conversation counts as long. The warning in Claude Code starts at the same size.
export const LONG_CHAT_TOKENS = 150_000;
const PARTS = ["inputUsd", "cacheReadUsd", "cacheWriteUsd", "outputUsd", "totalUsd"];

export const claudeProjects = (env = process.env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");

function sessionFiles(dir, since) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl")).flatMap((entry) => {
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    try {
      return fs.statSync(file).mtimeMs >= since ? [file] : [];
    } catch {
      return [];
    }
  });
}

export function contextOf(usage) {
  return ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].reduce((sum, key) => sum + (Number(usage?.[key]) || 0), 0);
}

function textLength(content) {
  if (typeof content === "string") return content.length;
  return Array.isArray(content) ? content.reduce((sum, part) => sum + (typeof part?.text === "string" ? part.text.length : 0), 0) : 0;
}

const addTo = (map, key, change) => {
  const row = map.get(key) || {};
  for (const [name, value] of Object.entries(change)) row[name] = (row[name] || 0) + value;
  map.set(key, row);
  return row;
};

async function readFile(file, since, report) {
  // .../<session>/subagents/<agent>.jsonl belongs to <session>.
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf("subagents");
  const inSubagent = at > 0;
  const session = inSubagent ? parts[at - 1] : path.basename(file, ".jsonl");
  const tools = new Map();
  let before = null;
  for await (const line of readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity })) {
    // Most lines are bookkeeping. Skipping them unparsed keeps this fast on large folders.
    if (!line.includes('"usage"') && !line.includes('"tool_result"')) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const message = row.message;
    const time = Date.parse(row.timestamp);
    if (!message || !(time >= since)) continue;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === "tool_use") tools.set(block.id, String(block.name));
        // A resumed or forked session repeats the old lines in a new file.
        if (block?.type !== "tool_result" || report.seen.has(block.tool_use_id)) continue;
        report.seen.add(block.tool_use_id);
        addTo(report.tools, tools.get(block.tool_use_id) || "other", { calls: 1, chars: textLength(block.content) });
      }
    }
    if (row.type !== "assistant" || !message.usage || message.model === "<synthetic>") continue;
    // One reply is written as several lines with the same id.
    if (report.seen.has(message.id)) continue;
    report.seen.add(message.id);
    const usage = message.usage;
    const context = contextOf(usage);
    const written = Number(usage.cache_creation_input_tokens) || 0;
    const cost = replyParts({
      model: message.model, inputTokens: usage.input_tokens, cacheReadTokens: usage.cache_read_input_tokens, cacheWriteTokens: written,
      cacheWrite1hTokens: usage.cache_creation?.ephemeral_1h_input_tokens, outputTokens: usage.output_tokens,
    });
    const change = { replies: 1, ...Object.fromEntries(PARTS.map((name) => [name, cost[name]])) };
    const subagent = inSubagent || row.isSidechain === true;
    for (const [name, value] of Object.entries({ ...change, context })) report.total[name] += value;
    if (subagent) addTo(report.kinds, "subagents", change);
    addTo(report.models, message.model, change);
    const own = addTo(report.sessions, session, change);
    own.last = Math.max(own.last || 0, time);
    own.longest = Math.max(own.longest || 0, context);
    if (row.cwd && !subagent) own.project = String(row.cwd).split(/[\\/]/).filter(Boolean).at(-1);
    if (context > LONG_CHAT_TOKENS) {
      report.long.replies += 1;
      report.long.beyondUsd += cost.cacheReadUsd * (1 - LONG_CHAT_TOKENS / context);
    }
    // Most of an already long prompt was written again. A much shorter prompt is a compaction, which is meant to do that.
    if (before && before.context > 20_000 && context > before.context * 0.6 && written > context * 0.5) {
      const idle = time - before.time > before.cacheMs;
      report.rebuilds[idle ? "idle" : "other"].count += 1;
      report.rebuilds[idle ? "idle" : "other"].usd += cost.cacheWriteUsd;
    }
    // Claude Code asks for a one hour cache on a plan and for five minutes elsewhere.
    const cacheMs = !written && before ? before.cacheMs : usage.cache_creation?.ephemeral_1h_input_tokens > 0 ? 60 * 60 * 1000 : 5 * 60 * 1000;
    before = { context, time, cacheMs };
  }
}

export async function planReport({ env = process.env, days = 7, now = Date.now() } = {}) {
  const since = now - days * DAY_MS;
  const report = {
    seen: new Set(), total: { replies: 0, context: 0, ...Object.fromEntries(PARTS.map((name) => [name, 0])) }, kinds: new Map(), models: new Map(), sessions: new Map(), tools: new Map(),
    long: { replies: 0, beyondUsd: 0 }, rebuilds: { idle: { count: 0, usd: 0 }, other: { count: 0, usd: 0 } },
  };
  for (const file of sessionFiles(claudeProjects(env), since)) {
    try {
      await readFile(file, since, report);
    } catch {
      // A file Claude Code removed meanwhile, or one that cannot be read, is left out.
    }
  }
  const { total, long, rebuilds } = report;
  const share = (usd) => (total.totalUsd > 0 ? usd / total.totalUsd : 0);
  const chars = [...report.tools.values()].reduce((sum, row) => sum + row.chars, 0);
  const top = (map, by) => [...map].sort((a, b) => b[1][by] - a[1][by]);
  return {
    days, replies: total.replies, sessions: report.sessions.size, listPriceUsd: total.totalUsd, averageContext: total.replies ? Math.round(total.context / total.replies) : 0,
    split: { reread: share(total.cacheReadUsd), stored: share(total.cacheWriteUsd), fresh: share(total.inputUsd), written: share(total.outputUsd) },
    long: { from: LONG_CHAT_TOKENS, replies: long.replies, beyondShare: share(long.beyondUsd) },
    rebuilds: { idle: { count: rebuilds.idle.count, share: share(rebuilds.idle.usd) }, other: { count: rebuilds.other.count, share: share(rebuilds.other.usd) } },
    subagentShare: share(report.kinds.get("subagents")?.totalUsd || 0),
    models: top(report.models, "totalUsd").map(([model, row]) => ({ model, replies: row.replies, share: share(row.totalUsd) })),
    top: top(report.sessions, "totalUsd").slice(0, 5).map(([session, row]) => ({ session: session.slice(0, 8), project: row.project || "", last: new Date(row.last).toISOString(), replies: row.replies, longest: row.longest, share: share(row.totalUsd) })),
    tools: top(report.tools, "chars").slice(0, 6).filter(([, row]) => row.chars > 0).map(([tool, row]) => ({ tool, calls: row.calls, share: chars ? row.chars / chars : 0 })),
  };
}

const percent = (value) => (value > 0 && value < 0.01 ? "<1%" : `${Math.round(value * 100)}%`);
const count = (value) => Math.round(value).toLocaleString("en-US");
const times = (value, word) => `${count(value)} ${word}${value === 1 ? "" : "s"}`;

// What stands out most, with what to do about it.
function advice(report) {
  const { long, rebuilds, subagentShare } = report;
  const tips = [
    [long.beyondShare, `Long conversations: ${percent(long.beyondShare)} went on re-reading what lay beyond ${count(long.from)} tokens. Use /clear for a new topic and /compact to go on with the same one.`],
    [rebuilds.idle.share, `Breaks: ${times(rebuilds.idle.count, "time")} a conversation went on after its cache had expired and was stored again in full (${percent(rebuilds.idle.share)}). The cache lasts up to an hour, so finish or /clear before a longer break.`],
    [rebuilds.other.share, `Cache misses: ${times(rebuilds.other.count, "time")} a conversation was stored again although its cache should still have been there (${percent(rebuilds.other.share)}). Changing the model or the tools in the middle does this.`],
    [subagentShare - 0.2, `Subagents used ${percent(subagentShare)}. You can limit them: stingyroute budget --subagent-calls 60`],
  ];
  return tips.filter(([size]) => size >= 0.03).sort((a, b) => b[0] - a[0]).map(([, text]) => text);
}

export function formatReport(report, { hookTokensSaved = 0 } = {}) {
  if (!report.replies) return `No Claude Code replies in the last ${times(report.days, "day")} on this computer.`;
  const { split } = report;
  const line = (label, value, note = "") => `  ${label.padEnd(34)} ${value.padStart(6)}  ${note}`.trimEnd();
  const lines = [
    `Claude Code on this computer, last ${times(report.days, "day")}`,
    `${times(report.replies, "reply").replace("replys", "replies")} in ${times(report.sessions, "session")}. The average reply had ${count(report.averageContext)} tokens of conversation to read.`,
    "",
    "Where it went",
    line("Reading the conversation again", percent(split.reread), "every reply reads all of it"),
    line("Storing new text for later replies", percent(split.stored), "files, command output, your messages"),
    line("What Claude wrote", percent(split.written), "including its thinking"),
    line("Text that was not stored", percent(split.fresh)),
    "",
    "Biggest sessions",
    ...report.top.map((row) => line(`${row.last.slice(0, 10)}  ${(row.project || row.session).slice(0, 21)}`, percent(row.share), `${times(row.replies, "reply").replace("replys", "replies")}, up to ${count(row.longest)} tokens`)),
    "",
    "Models",
    ...report.models.slice(0, 5).map((row) => line(row.model, percent(row.share), times(row.replies, "reply").replace("replys", "replies"))),
    ...(report.tools.length ? ["", "Text that came back from tools (images left out)", ...report.tools.map((row) => line(row.tool.slice(0, 34), percent(row.share), times(row.calls, "call")))] : []),
  ];
  const tips = advice(report);
  if (tips.length) lines.push("", "What would help most", ...tips.map((tip) => `  - ${tip}`));
  if (hookTokensSaved > 0) lines.push("", `StingyRoute has kept about ${count(hookTokensSaved)} tokens of tool output out of your conversations so far.`);
  lines.push("", `Shares use API list prices, at which this would be about $${report.listPriceUsd.toFixed(2)}. On a plan you do not pay that, and Anthropic does not say exactly`, "how a plan counts, so read them as a guide. Other computers, the Claude app and claude.ai are not included.");
  return lines.join("\n");
}
