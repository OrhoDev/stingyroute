// npm run bench: replays the fixture corpus through the proxy and checks determinism, prefix stability and
// verbatim passthrough, then prices what the upstream received. Offline, no keys, no spend.
// Options: --trace <file> also prices recorded provider usage (see bench/compare.js).
import assert from "node:assert/strict";
import { allFixtures, guardFixtures } from "./fixtures.js";
import { compareFixture, loadExtraFixtures, printComparison, printPhase3, printTrace } from "./compare.js";
import { SSE_REPLY, inputCost, prefixBreaks, replay } from "./harness.js";
import { runPhase4 } from "./phase4.js";

const OFF = { lineDedup: false, cacheBoosters: { anthropicSystemSplit: false, anthropicSystemSplitPassthrough: false } };
const ON = { lineDedup: true, cacheBoosters: { anthropicSystemSplit: true, anthropicSystemSplitPassthrough: true } };
const SPLIT_ONLY = { ...ON, lineDedup: false };
const usd = (value) => `$${value.toFixed(4)}`;
const percent = (from, to) => (from ? `${(((from - to) / from) * 100).toFixed(1)}%` : "0.0%");

const args = process.argv.slice(2);
const traceFlag = args.findIndex((arg) => arg === "--trace" || arg.startsWith("--trace="));
const traceFile = traceFlag < 0 ? "" : args[traceFlag].slice("--trace=".length) || args[traceFlag + 1] || "";
if (traceFlag >= 0 && !traceFile) throw new Error("--trace needs a file");

const rows = [];
const compared = [];
const measured = [];
const guard = { turns: 0, exact: 0 };
const extra = await loadExtraFixtures();
const core = allFixtures();
const guards = guardFixtures();
let failures = 0;
const totals = { client: 0, off: 0, split: 0, on: 0, turns: 0, defaults: 0 };

for (const fixture of [...core, ...guards, ...extra.fixtures]) {
  const check = (name, fn) => {
    try {
      fn();
    } catch (err) {
      failures += 1;
      console.log(`FAIL ${fixture.name}: ${name}: ${err.message.split("\n")[0]}`);
    }
  };
  const onSettings = { ...ON, ...fixture.on };
  let off;
  let on;
  let again;
  let splitOnly;
  let defaults;
  try {
    off = await replay(fixture, { ...OFF, ...fixture.off }, fixture.offEnv);
    on = await replay(fixture, onSettings, fixture.onEnv);
    again = await replay(fixture, onSettings, fixture.onEnv);
    // Phase 3 fixtures only compare their own switch.
    splitOnly = fixture.phase3 ? null : await replay(fixture, SPLIT_ONLY);
    defaults = fixture.phase3 ? off : await replay(fixture);
  } catch (err) {
    check("replay", () => { throw err; });
    continue;
  }
  check("same bytes on a second replay", () => on.forEach((r, i) => assert.equal(again[i].sent.body, r.sent.body, `turn ${i}`)));
  check("earlier messages resent unchanged", () => assert.deepEqual(prefixBreaks(on), []));
  check("client prompt_cache_key and session_id kept", () => on.forEach(({ turn, sent }) => {
    const [from, to] = [JSON.parse(turn.body), JSON.parse(sent.body)];
    for (const field of ["prompt_cache_key", "session_id"]) if (from[field] !== undefined) assert.equal(to[field], from[field]);
  }));
  check("headers forwarded", () => on.forEach(({ turn, sent }) => {
    for (const name of ["anthropic-beta", "x-codex-turn-state"]) {
      if (turn.headers[name] && !fixture.mode.startsWith("api-")) assert.equal(sent.headers[name], turn.headers[name], name);
    }
  }));
  if (fixture.verify) check("diagnostics", () => measured.push(fixture.verify(on)));
  if (fixture.verbatim) {
    guard.turns += on.length;
    guard.exact += on.filter((r, i) => [r, off[i], defaults[i]].every(({ sent, turn }) => sent.body === turn.body)).length;
    check("anthropic-beta byte for byte", () => on.forEach(({ turn, sent }) => assert.equal(sent.headers["anthropic-beta"], turn.headers["anthropic-beta"])));
    check("safeguards request byte for byte", () => on.forEach(({ turn, sent }) => assert.equal(sent.body, turn.body)));
    check("safeguard_results and tool_use IDs byte for byte", () => on.forEach(({ response }) => assert.equal(response.text, SSE_REPLY)));
  }
  const price = (results, side) => inputCost(results.map(({ turn, sent }) => ({ at: turn.at, body: JSON.parse(side === "client" ? turn.body : sent.body) })), fixture.mode);
  compared.push({ ...compareFixture({ fixture, off, on }), guard: guards.includes(fixture), phase3: fixture.phase3 });
  if (!core.includes(fixture)) continue;
  totals.defaults += price(defaults, "sent").usd;
  const cost = { client: price(on, "client"), off: price(off, "sent"), split: price(splitOnly, "sent"), on: price(on, "sent") };
  totals.client += cost.client.usd;
  totals.off += cost.off.usd;
  totals.split += cost.split.usd;
  totals.on += cost.on.usd;
  totals.turns += fixture.turns.length;
  rows.push({
    fixture: fixture.name,
    turns: fixture.turns.length,
    "client direct": usd(cost.client.usd),
    "J off": usd(cost.off.usd),
    "split only": usd(cost.split.usd),
    "J on": usd(cost.on.usd),
    "J saving": percent(cost.off.usd, cost.on.usd),
    "cache read tok (off>on)": `${cost.off.read}>${cost.on.read}`,
  });
}

console.table(rows);
console.log(`${totals.turns} turns | client direct ${usd(totals.client)} | J off ${usd(totals.off)} | split only ${usd(totals.split)} | split + dedup ${usd(totals.on)} | J saves ${percent(totals.off, totals.on)} of input cost over J off`);
console.log(`Default settings (line dedup off): ${usd(totals.defaults)}, ${percent(totals.client, totals.defaults)} below client direct. "J on" turns on features that are off by default.`);
console.log("Input-side list-price estimates (4 characters per token, simulated prompt cache) on synthetic fixtures. Not billed amounts.");
console.log("Prices: list prices from src/pricing.js, claude-sonnet-5-6 and gpt-6.1-terra for the OpenAI-format fixtures.");
console.log("Cache writes: Anthropic 1.25x input (5m) or 2x (1h), OpenAI 1.25x (30m).");

if (printComparison(compared) > 0) failures += 1;
printPhase3(compared, measured);
console.log(`Safeguards passthrough: ${guard.exact}/${guard.turns} auto-mode turns byte-identical with default settings, feature off and feature on.`);
if (guard.exact !== guard.turns) failures += 1;
if (!extra.found) console.log("Phase 3 fixtures: test/fixtures/phase3/ not present.");
else console.log(`Phase 3 fixtures: ${extra.fixtures.length} included${extra.skipped.length ? `, skipped ${extra.skipped.join(", ")}` : ""}. They are not in the totals of the first two tables.`);
if (extra.skipped.length) failures += 1;
failures += await runPhase4();
if (traceFile) printTrace(traceFile);
else console.log("\nRun labelled: fixture replay, not a live bill. No paid calls were made. Use --trace <file> for recorded usage.");
console.log(failures ? `${failures} check(s) FAILED` : "All determinism and passthrough checks passed.");
process.exitCode = failures ? 1 : 0;
