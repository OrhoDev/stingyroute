// How full Claude's plan limits were, and when: one line per reading in <home>/limits.jsonl. `stingyroute usage` holds
// these against the tokens used in between, which shows whether a limit still lasts as long as it did.
import fs from "node:fs";
import path from "node:path";
import { stingyHome } from "./config.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 90 * DAY_MS;
const MAX_BYTES = 2 * 1024 * 1024;
export const LIMIT_KINDS = { seven_day: "Weekly limit", five_hour: "5-hour limit" };
// Two readings belong to the same window when their reset times are this close.
const SAME_RESET_MS = 30 * 60 * 1000;
// Percentages move in whole points, so a few points say little.
const MIN_POINTS = 10;
// The limit rose by this much over a stretch in which Claude Code wrote nothing here.
const AWAY_POINTS = 3;
const AWAY_MS = 15 * 60 * 1000;
const LAST_TURN_MS = 5 * 60 * 1000;

const limitFile = () => path.join(stingyHome(), "limits.jsonl");

export function recordLimits(limits, now = Date.now()) {
  const lines = (Array.isArray(limits) ? limits : []).flatMap(({ kind, percentUsed, resetsAt } = {}) => {
    const reset = typeof resetsAt === "number" ? resetsAt : Date.parse(resetsAt);
    if (!Object.hasOwn(LIMIT_KINDS, kind) || typeof percentUsed !== "number" || !(percentUsed >= 0) || !(reset > now)) return [];
    return [`${JSON.stringify({ at: now, kind, percent: percentUsed, reset })}\n`];
  });
  if (!lines.length) return 0;
  const file = limitFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, lines.join(""), { mode: 0o600 });
  if (fs.statSync(file).size > MAX_BYTES) {
    const kept = readLimits(now).slice(-10_000);
    const next = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(next, kept.map((row) => `${JSON.stringify(row)}\n`).join(""), { mode: 0o600 });
    fs.renameSync(next, file);
  }
  return lines.length;
}

export function readLimits(now = Date.now()) {
  let text;
  try {
    text = fs.readFileSync(limitFile(), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line);
      const sound = Object.hasOwn(LIMIT_KINDS, row.kind) && [row.at, row.percent, row.reset].every(Number.isFinite);
      return sound && row.at > now - KEEP_MS && row.at <= now ? [row] : [];
    } catch {
      return [];
    }
  }).sort((a, b) => a.at - b.at);
}

// Tells what was used after `from` and up to `to`. A long log holds tens of thousands of replies, so the sums are kept.
function spendIndex(spend) {
  const rows = [...spend].sort((a, b) => a.time - b.time);
  const sums = [0];
  for (const row of rows) sums.push(sums.at(-1) + row.usd);
  const upTo = (time) => {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rows[middle].time <= time) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  return (from, to) => {
    const [a, b] = [upTo(from), upTo(Math.max(from, to))];
    return { replies: b - a, usd: sums[b] - sums[a] };
  };
}

// Each rise of a limit, with what Claude Code used on this computer meanwhile.
function rises(readings, used) {
  const windows = [];
  for (const row of readings) {
    let window = windows.findLast((item) => Math.abs(item.reset - row.reset) < SAME_RESET_MS);
    if (!window) windows.push(window = { reset: row.reset, last: row, rises: [] });
    // Another open session can report an older, lower figure.
    if (row.percent <= window.last.percent) continue;
    const from = window.last;
    window.last = row;
    const points = row.percent - from.percent;
    const away = points >= AWAY_POINTS && row.at - from.at >= AWAY_MS && used(from.at, row.at - LAST_TURN_MS).replies === 0;
    window.rises.push({ at: row.at, points, away, usd: used(from.at, row.at).usd });
  }
  return windows.flatMap((window) => window.rises);
}

// What one percent of each limit covered in the last `days`, and in as many days before.
export function limitReport(readings, spend, { days, now }) {
  const start = now - days * DAY_MS;
  const before = start - days * DAY_MS;
  const used = spendIndex(spend);
  const kinds = Object.keys(LIMIT_KINDS).flatMap((kind) => {
    const own = readings.filter((row) => row.kind === kind);
    if (!own.length) return [];
    const all = rises(own, used);
    const period = (from, to) => {
      const rows = all.filter((row) => row.at > from && row.at <= to);
      const seen = rows.filter((row) => !row.away);
      const points = seen.reduce((sum, row) => sum + row.points, 0);
      const usd = seen.reduce((sum, row) => sum + row.usd, 0);
      return { points, awayPoints: rows.reduce((sum, row) => sum + (row.away ? row.points : 0), 0), usdPerPoint: points >= MIN_POINTS && usd > 0 ? usd / points : null };
    };
    const recent = period(start, now);
    const earlier = period(before, start);
    return [{ kind, recent, earlier, change: recent.usdPerPoint && earlier.usdPerPoint ? recent.usdPerPoint / earlier.usdPerPoint - 1 : null }];
  });
  const usedBefore = used(before, start).usd;
  return { since: readings.length ? readings[0].at : null, kinds, useChange: usedBefore > 0 ? used(start, now).usd / usedBefore - 1 : null };
}
