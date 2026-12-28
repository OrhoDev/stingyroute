// The limit tracker: readings kept by the plugin or the proxy, held against the use on this computer.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { limitReport, readLimits, recordLimits } from "../src/limit-log.js";
import { formatReport, planReport } from "../src/plan-report.js";
import { register } from "../hooks/module.js";
import { keepLimits } from "../src/passthrough-claude.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2026-12-28T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let dir;
const originalHome = process.env.STINGYROUTE_HOME;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-limits-"));
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
});
afterEach(() => {
  if (originalHome === undefined) delete process.env.STINGYROUTE_HOME;
  else process.env.STINGYROUTE_HOME = originalHome;
  // Windows can hold a file that was just read for a moment longer.
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const reading = (at, percent, reset, kind = "seven_day") => ({ at, kind, percent, reset });
// One reply per hour, each worth `usd`, and a weekly limit that rises by `points` with each.
function week(end, usd, points, hours = 20) {
  const start = end - 6 * DAY;
  const spend = [];
  const readings = [reading(start, 0, end + DAY / 2)];
  for (let i = 1; i <= hours; i += 1) {
    spend.push({ time: start + i * HOUR - 1000, usd });
    readings.push(reading(start + i * HOUR, i * points, end + DAY / 2));
  }
  return { spend, readings };
}
const join = (...weeks) => [weeks.flatMap((item) => item.readings).sort((a, b) => a.at - b.at), weeks.flatMap((item) => item.spend)];
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);
const compare = (...weeks) => limitReport(...join(...weeks), { days: 7, now: NOW });

describe("limit report", () => {
  it("says when 1% covers less than the week before", () => {
    const { kinds: [row], useChange } = compare(week(NOW - 7 * DAY, 2, 1), week(NOW, 2, 2));
    near(row.earlier.usdPerPoint, 2);
    near(row.recent.usdPerPoint, 1);
    near(row.change, -0.5);
    near(useChange, 0);
  });

  it("does not blame the limit when only the use went up", () => {
    const { kinds: [row], useChange } = compare(week(NOW - 7 * DAY, 2, 1), week(NOW, 6, 3));
    near(row.change, 0);
    near(useChange, 2);
  });

  it("says nothing about a few points", () => {
    const { kinds: [row] } = compare(week(NOW - 7 * DAY, 2, 1, 9), week(NOW, 2, 2));
    assert.equal(row.earlier.usdPerPoint, null);
    assert.equal(row.change, null);
  });

  it("ignores older figures from another session and starts again after a reset", () => {
    const readings = [reading(NOW - 5 * HOUR, 40, NOW - HOUR), reading(NOW - 4 * HOUR, 55, NOW - HOUR), reading(NOW - 3.9 * HOUR, 41, NOW - HOUR + 60_000), reading(NOW - 3 * HOUR, 60, NOW - HOUR), reading(NOW - 30 * 60_000, 5, NOW + 6 * DAY)];
    const { kinds: [row] } = limitReport(readings, [{ time: NOW - 4.5 * HOUR, usd: 30 }, { time: NOW - 3.5 * HOUR, usd: 10 }], { days: 7, now: NOW });
    assert.equal(row.recent.points, 20);
    near(row.recent.usdPerPoint, 2);
  });

  it("keeps a rise during a break apart", () => {
    const { spend, readings } = week(NOW, 2, 1);
    const last = readings.at(-1);
    readings.push(reading(last.at + 10 * HOUR, last.percent + 30, last.reset));
    spend.push({ time: last.at + 10 * HOUR - 1000, usd: 2 });
    const { kinds: [row] } = limitReport(readings, spend, { days: 7, now: NOW });
    assert.equal(row.recent.awayPoints, 30);
    near(row.recent.usdPerPoint, 2);
  });

  it("stays quick on a full log", () => {
    const spend = Array.from({ length: 50_000 }, (_, i) => ({ time: NOW - i * 20_000, usd: 0.1 }));
    const readings = Array.from({ length: 10_000 }, (_, i) => reading(NOW - (10_000 - i) * 100_000, i % 100, NOW - Math.floor((10_000 - i) / 100) * 1e7, "five_hour"));
    const started = performance.now();
    limitReport(readings, spend, { days: 7, now: NOW });
    assert.ok(performance.now() - started < 1000);
  });
});

describe("limit log", () => {
  it("keeps sound readings only", () => {
    const resetsAt = new Date(NOW + HOUR).toISOString();
    assert.equal(recordLimits([{ kind: "five_hour", percentUsed: 12.5, resetsAt }, { kind: "spend_limit", percentUsed: 5, resetsAt }, { kind: "seven_day", percentUsed: "7", resetsAt }, { kind: "seven_day", percentUsed: 7 }], NOW), 1);
    fs.appendFileSync(path.join(dir, "home", "limits.jsonl"), "{cut off\n");
    assert.deepEqual(readLimits(NOW), [reading(NOW, 12.5, NOW + HOUR, "five_hour")]);
    assert.equal(recordLimits("nonsense", NOW), 0);
    assert.deepEqual(readLimits(NOW + 100 * DAY), []);
  });

  it("does not grow without end", () => {
    const file = path.join(dir, "home", "limits.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(reading(NOW - 1, 1, NOW + HOUR))}\n`.repeat(32_000));
    recordLimits([{ kind: "seven_day", percentUsed: 9, resetsAt: NOW + HOUR }], NOW);
    const rows = readLimits(NOW);
    assert.equal(rows.length, 10_000);
    assert.equal(rows.at(-1).percent, 9);
  });

  it("is written by the plugin when a limit moved, and never holds the session up", async () => {
    let hook;
    register((event, ...rest) => { if (event === "session.measure") hook = rest.at(-1); });
    const run = async (argv, { stdin }) => {
      const { status } = spawnSync(process.execPath, argv.slice(1), { input: stdin, env: process.env });
      assert.equal(status, 0);
    };
    const $ = { plugin: { root: ROOT }, process: { run } };
    const next = (e) => ({ changed: e.changed });
    const limits = [{ kind: "seven_day", percentUsed: 42, resetsAt: new Date(Date.now() + DAY).toISOString() }];
    await hook($, { changed: ["cost"], rateLimits: limits }, next);
    assert.equal(readLimits().length, 0);
    assert.deepEqual(await hook($, { changed: ["rateLimits"], rateLimits: limits }, next), { changed: ["rateLimits"] });
    assert.equal(readLimits()[0].percent, 42);
    const broken = { ...$, process: { run: async () => { throw new Error("no node"); } } };
    assert.deepEqual(await hook(broken, { changed: ["rateLimits"], rateLimits: limits }, next), { changed: ["rateLimits"] });
  });
});

describe("limits seen by the proxy", () => {
  const seen = (week) => ({ at: Date.now(), headers: { "7d-utilization": String(week), "7d-reset": String(Math.round((Date.now() + DAY) / 1000)) } });

  it("are kept once for each whole point, and only by a started proxy", () => {
    const runtime = { claudeRateLimit: seen(0.29) };
    keepLimits(runtime);
    assert.equal(readLimits().length, 0);
    runtime.limitLog = true;
    const headers = runtime.claudeRateLimit.headers;
    for (const value of ["0.29", "0.293", "0.299", "0.30"]) {
      runtime.claudeRateLimit = { at: Date.now(), headers: { ...headers, "7d-utilization": value } };
      keepLimits(runtime);
    }
    assert.deepEqual(readLimits().map((row) => row.percent), [29, 30]);
  });
});

describe("limits in stingyroute usage", () => {
  const session = (rows) => {
    const file = path.join(dir, "projects", "p", "a.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(({ time, usd }, i) => JSON.stringify({ type: "assistant", timestamp: new Date(time).toISOString(), cwd: "/work/shop", entrypoint: i % 2 ? "sdk-cli" : "cli", message: { id: `m${i}`, model: "claude-opus-5-6", content: [], usage: { output_tokens: usd * 50_000 } } })).join("\n"));
  };
  const keep = (readings) => {
    fs.mkdirSync(path.join(dir, "home"), { recursive: true });
    fs.writeFileSync(path.join(dir, "home", "limits.jsonl"), readings.map((row) => `${JSON.stringify(row)}\n`).join(""));
  };
  const report = () => planReport({ env: { CLAUDE_CONFIG_DIR: dir }, now: NOW });

  it("compares with the week before without counting it as this week", async () => {
    const [readings, spend] = join(week(NOW - 7 * DAY, 2, 1), week(NOW, 2, 2));
    session(spend);
    keep(readings);
    const got = await report();
    assert.equal(got.replies, 20);
    near(got.listPriceUsd, 40);
    const text = formatReport(got);
    assert.match(text, /Weekly limit: 1% covered about \$1\.00 of use, and \$2\.00 in the 7 days before \(50% less\)/);
    assert.match(text, /now fills up faster for the same work\. Your own use here was about the same\./);
    assert.match(text, /Background runs \(claude -p and the Agent SDK\) used 50%/);
  });

  it("explains itself before there are readings", async () => {
    session([{ time: NOW - HOUR, usd: 1 }]);
    assert.match(formatReport(await report()), /No readings yet\. The StingyRoute plugin collects them/);
  });
});
