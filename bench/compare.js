// Comparison and cache-integrity reporting for npm run bench, plus recorded usage traces (--trace) and
// extra fixtures from test/fixtures/phase3/. Offline: nothing here calls a provider.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inputCost, prefixBreaks, unmarked } from "./harness.js";
import { rateCard } from "../src/pricing.js";
import { phase3Fixture } from "./phase3.js";

export const PHASE3_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures", "phase3");

const usd = (value) => `$${value.toFixed(4)}`;
const signed = (value) => (value < 0 ? `-${usd(-value)}` : usd(value));
const isReadBlob = (name) => /(^|__)read_blob$/.test(String(name || ""));

// Removes read_blob calls and their results. A client talking to the provider directly never makes them.
export function stripReadBlob(text) {
  const body = JSON.parse(text);
  const ids = new Set();
  const items = body.messages || body.input;
  if (!Array.isArray(items)) return text;
  for (const item of items) {
    for (const block of Array.isArray(item.content) ? item.content : []) if (block.type === "tool_use" && isReadBlob(block.name)) ids.add(block.id);
    for (const call of item.tool_calls || []) if (isReadBlob(call.function?.name)) ids.add(call.id);
    if (item.type === "function_call" && isReadBlob(item.name)) ids.add(item.call_id);
  }
  if (!ids.size) return text;
  const kept = [];
  for (const item of items) {
    if (ids.has(item.tool_call_id) || ids.has(item.call_id)) continue;
    const next = { ...item };
    if (Array.isArray(item.content)) {
      next.content = item.content.filter((block) => !ids.has(block.id) && !ids.has(block.tool_use_id));
      if (item.content.length && !next.content.length) continue;
    }
    if (item.tool_calls) {
      next.tool_calls = item.tool_calls.filter((call) => !ids.has(call.id));
      if (!next.tool_calls.length) delete next.tool_calls;
      if (item.tool_calls.length && !next.tool_calls && !next.content) continue;
    }
    kept.push(next);
  }
  body[body.messages ? "messages" : "input"] = kept;
  return JSON.stringify(body);
}

const entries = (results, pick) => results.map(({ turn, sent }) => ({ at: turn.at, body: JSON.parse(pick(turn, sent)) }));

// The same turns as if the agent had never called read_blob. A turn that only fetched a blob disappears with it.
function withoutRetrieval(results, pick) {
  const last = new Map();
  return results.flatMap(({ turn, sent }) => {
    const text = pick(turn, sent);
    const stripped = stripReadBlob(text);
    const body = JSON.parse(stripped);
    const history = unmarked(body.messages || body.input);
    if (stripped !== text && last.get(turn.lane) === history) return [];
    last.set(turn.lane, history);
    return [{ at: turn.at, body }];
  });
}

// Prices one fixture's three replays. `gross` compares without any read_blob traffic, and `retrieval` is what
// that traffic added to the StingyRoute side. Replays send one upstream request per turn, so pings are zero.
export function compareFixture({ fixture, off, on }) {
  const price = (list) => inputCost(list, fixture.mode);
  const direct = price(withoutRetrieval(on, (turn) => turn.body));
  const without = price(withoutRetrieval(off, (turn, sent) => sent.body));
  const withFeature = price(entries(on, (turn, sent) => sent.body));
  const stripped = price(withoutRetrieval(on, (turn, sent) => sent.body));
  const clientBreaks = new Set(prefixBreaks(on.map(({ turn }) => ({ turn, sent: turn }))));
  return {
    fixture: fixture.name,
    turns: fixture.turns.length,
    direct,
    off: without,
    on: withFeature,
    retrievalUsd: withFeature.usd - stripped.usd,
    pingUsd: 0,
    // A change the client made itself is expected. One that only the forwarded side has is not.
    unexpected: prefixBreaks(on).filter((index) => !clientBreaks.has(index)).length,
    clientChanges: clientBreaks.size,
  };
}

const GROUPS = [
  ["O", "arrival filters (STINGYROUTE_ARRIVAL_FILTERS=1)"],
  ["M", "TTL advisor applied (STINGYROUTE_TTL_APPLY=1)"],
  ["N", "diagnostics (always on, read-only)"],
];

// Phase 3 fixtures, one feature at a time. "off" and "on" differ only in the switch the fixture names.
export function printPhase3(rows, exact) {
  const counted = rows.filter((row) => row.phase3);
  if (!counted.length) return;
  const cell = (row, mode) => `${row[mode].fresh} / ${row[mode].read} / ${row[mode].write}`;
  console.log("\nPhase 3 features, each measured alone (fixture replay, not a live bill)");
  console.table(counted.map((row) => ({
    fixture: row.fixture,
    turns: row.turns,
    "off: uncached / read / write tok": cell(row, "off"),
    "on: uncached / read / write tok": cell(row, "on"),
    "off cost": usd(row.off.usd),
    "on cost": usd(row.on.usd),
    "of which read_blob": usd(row.retrievalUsd),
    "net saving": `${signed(row.off.usd - row.on.usd)} (${((1 - row.on.usd / row.off.usd) * 100).toFixed(1)}%)`,
  })));
  for (const [group, label] of GROUPS) {
    const own = counted.filter((row) => row.phase3 === group);
    if (!own.length) continue;
    const sum = (pick) => own.reduce((total, row) => total + pick(row), 0);
    const [off, on, retrieval] = [sum((row) => row.off.usd), sum((row) => row.on.usd), sum((row) => row.retrievalUsd)];
    console.log(`  ${group}, ${label}: ${usd(off)} -> ${usd(on)}, net ${signed(off - on)} (${((1 - on / off) * 100).toFixed(1)}%) after ${usd(retrieval)} of read_blob retrieval`);
  }
  for (const line of exact) console.log(`  ${line}`);
}

export function printComparison(rows) {
  // Auto-mode fixtures are left out of the totals, as in the first table, but stay in the integrity table.
  const counted = rows.filter((row) => !row.guard && !row.phase3);
  const total = (mode, field) => counted.reduce((sum, row) => sum + row[mode][field], 0);
  console.log("\nComparison: same corpus, three ways (fixture replay, not a live bill)");
  console.table([
    ["client direct", "direct"],
    ["StingyRoute, feature off", "off"],
    ["StingyRoute, feature on", "on"],
  ].map(([label, mode]) => ({
    mode: label,
    "uncached input tok": total(mode, "fresh"),
    "cache read tok": total(mode, "read"),
    "cache write tok": total(mode, "write"),
    "output tok": "not measured",
    "thinking tok": "not measured",
    "input cost": usd(total(mode, "usd")),
  })));
  console.log("Output and thinking tokens need recorded provider usage (--trace): fixtures contain no model replies.");
  console.log("Feature = split system cache breakpoint + cross-output line dedup. Phase 3 features are measured on their own below.");

  console.log("\nNet input savings, feature on");
  const on = total("on", "usd");
  const retrieval = counted.reduce((sum, row) => sum + row.retrievalUsd, 0);
  const pings = counted.reduce((sum, row) => sum + row.pingUsd, 0);
  for (const [label, base] of [["vs client direct", total("direct", "usd")], ["vs feature off", total("off", "usd")]]) {
    const gross = base - (on - retrieval);
    console.log(`  ${label}: gross ${signed(gross)} - read_blob retrieval ${usd(retrieval)} - keep-warm pings ${usd(pings)} = net ${signed(gross - retrieval - pings)}`);
  }

  console.log("\nCache integrity: forwarded prefix compared with the previous turn of the same lane");
  console.table(rows.map((row) => ({
    fixture: row.fixture,
    turns: row.turns,
    "unexpected changes": row.unexpected,
    "client's own changes": row.clientChanges,
    "cache read tok direct": row.direct.read,
    "cache read tok StingyRoute": row.on.read,
    "cache write tok direct": row.direct.write,
    "cache write tok StingyRoute": row.on.write,
  })));
  const unexpected = rows.reduce((sum, row) => sum + row.unexpected, 0);
  console.log(`Unexpected prefix changes: ${unexpected} (target 0)`);
  return unexpected;
}

// --- recorded traces -------------------------------------------------------------------------------------------

// A JSON array, { records: [...] }, or one JSON object per line.
export function parseTrace(text) {
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : parsed.records || [parsed];
  } catch {
    return trimmed.split(/\r?\n/).filter((line) => line.trim()).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`trace line ${index + 1} is not JSON`);
      }
    });
  }
}

// Anthropic, OpenAI chat and OpenAI Responses usage objects, split the same way.
export function usageBuckets(usage = {}) {
  const n = (value) => Number(value) || 0;
  if (usage.prompt_tokens !== undefined || usage.input_tokens_details !== undefined) {
    const read = n(usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens);
    const thinking = n(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens);
    return { fresh: n(usage.prompt_tokens ?? usage.input_tokens) - read, read, write5m: 0, write1h: 0, output: n(usage.completion_tokens ?? usage.output_tokens), thinking };
  }
  const write1h = n(usage.cache_creation?.ephemeral_1h_input_tokens);
  const write = usage.cache_creation_input_tokens === undefined ? write1h + n(usage.cache_creation?.ephemeral_5m_input_tokens) : n(usage.cache_creation_input_tokens);
  return {
    fresh: n(usage.input_tokens),
    read: n(usage.cache_read_input_tokens),
    write5m: Math.max(0, write - write1h),
    write1h,
    output: n(usage.output_tokens),
    // Included in output_tokens, shown on its own.
    thinking: n(usage.output_tokens_details?.thinking_tokens),
  };
}

// List price of recorded usage, beside the billed amount where the trace has one. Records are grouped by `arm`
// (for example "direct", "off", "on"). Retrieval turns are already in the usage; pings are marked by `kind`.
export function summarizeTrace(records) {
  const arms = new Map();
  for (const record of records) {
    const name = String(record.arm || "recorded");
    const arm = arms.get(name) || { arm: name, requests: 0, pings: 0, fresh: 0, read: 0, write: 0, output: 0, thinking: 0, listUsd: 0, pingUsd: 0, billedUsd: 0, billed: 0, listOfBilledUsd: 0, unpriced: 0 };
    arms.set(name, arm);
    const tokens = usageBuckets(record.usage);
    const ping = record.kind === "keep_warm_ping";
    arm.requests += 1;
    arm.pings += ping ? 1 : 0;
    for (const field of ["fresh", "read", "output", "thinking"]) arm[field] += tokens[field];
    arm.write += tokens.write5m + tokens.write1h;
    const billed = typeof record.billedUsd === "number" ? record.billedUsd : null;
    if (billed !== null) {
      arm.billedUsd += billed;
      arm.billed += 1;
    }
    const price = rateCard(record.model, [], tokens.fresh + tokens.read + tokens.write5m + tokens.write1h);
    if (!price) {
      arm.unpriced += 1;
      continue;
    }
    const list = (tokens.fresh * price.input + tokens.read * price.cacheRead + tokens.write5m * price.write
      + tokens.write1h * (price.write1h ?? price.write) + tokens.output * price.output) / 1e6;
    arm.listUsd += list;
    if (billed !== null) arm.listOfBilledUsd += list;
    if (ping) arm.pingUsd += list;
  }
  return [...arms.values()];
}

export function printTrace(file) {
  const records = parseTrace(fs.readFileSync(file, "utf8"));
  if (!records.length) throw new Error("trace has no records");
  const arms = summarizeTrace(records);
  console.log(`\nRecorded trace: ${records.length} records from ${path.basename(file)}, priced at list rates`);
  console.table(arms.map((arm) => ({
    arm: arm.arm,
    requests: arm.requests,
    "uncached input tok": arm.fresh,
    "cache read tok": arm.read,
    "cache write tok": arm.write,
    "output tok": arm.output,
    "of which thinking": arm.thinking,
    "keep-warm pings": `${arm.pings} (${usd(arm.pingUsd)})`,
    "list cost": usd(arm.listUsd),
    "billed": arm.billed ? `${usd(arm.billedUsd)} (${arm.billed}/${arm.requests})` : "none recorded",
  })));
  for (const arm of arms) {
    if (arm.unpriced) console.log(`  ${arm.arm}: ${arm.unpriced} record(s) name a model with no list price and are left out of list cost.`);
    if (arm.billed) console.log(`  ${arm.arm}: list price minus billed, over the ${arm.billed} billed record(s): ${signed(arm.listOfBilledUsd - arm.billedUsd)}`);
  }
  const on = arms.find((arm) => arm.arm === "on");
  for (const base of arms.filter((arm) => arm.arm === "direct" || arm.arm === "off")) {
    if (on) console.log(`  net list-price saving, on vs ${base.arm} (retrieval turns and pings included): ${signed(base.listUsd - on.listUsd)}`);
  }
}

// --- phase3 fixtures -------------------------------------------------------------------------------------------

// Each file under test/fixtures/phase3/ is JSON, or a module exporting `fixtures` (array or function). A fixture is
// { name, mode, turns: [{ at, lane, headers, body }], verbatim?, on?, off?, onEnv?, offEnv? }, where on/off are
// settings overrides and onEnv/offEnv are environment switches. Other files are listed as skipped.
export async function loadExtraFixtures(dir = PHASE3_DIR) {
  const fixtures = [];
  const skipped = [];
  if (!fs.existsSync(dir)) return { found: false, fixtures, skipped };
  const modes = new Set(["claude-sub", "codex-sub", "api-anthropic", "api-openai"]);
  const usable = (item) => item && typeof item.name === "string" && modes.has(item.mode) && Array.isArray(item.turns)
    && item.turns.length && item.turns.every((turn) => typeof turn.body === "string" && typeof turn.lane === "string" && turn.headers);
  const files = fs.readdirSync(dir, { recursive: true }).map(String).sort();
  for (const name of files) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    let found = [];
    if (/\.json$/.test(name)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      found = [parsed.fixtures || parsed].flat();
    } else if (/\.m?js$/.test(name)) {
      const module = await import(pathToFileURL(file).href);
      const exported = module.fixtures || module.default;
      found = [(typeof exported === "function" ? await exported() : exported) || []].flat();
    }
    const good = found.some(usable) ? found.filter(usable) : phase3Fixture(name, found);
    fixtures.push(...good);
    if (!good.length) skipped.push(name);
  }
  return { found: true, fixtures, skipped };
}
