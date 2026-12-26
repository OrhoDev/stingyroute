// npm run bench: replays the fixture corpus through the proxy and checks determinism, prefix stability and
// verbatim passthrough, then prices what the upstream received. Offline, no keys, no spend.
import assert from "node:assert/strict";
import { allFixtures } from "./fixtures.js";
import { SSE_REPLY, inputCost, prefixBreaks, replay } from "./harness.js";

const OFF = { lineDedup: false, cacheBoosters: { anthropicSystemSplit: false, anthropicSystemSplitPassthrough: false } };
const ON = { lineDedup: true, cacheBoosters: { anthropicSystemSplit: true, anthropicSystemSplitPassthrough: true } };
const SPLIT_ONLY = { ...ON, lineDedup: false };
const usd = (value) => `$${value.toFixed(4)}`;
const percent = (from, to) => (from ? `${(((from - to) / from) * 100).toFixed(1)}%` : "0.0%");

const rows = [];
let failures = 0;
const totals = { client: 0, off: 0, split: 0, on: 0, turns: 0 };

for (const fixture of allFixtures()) {
  const check = (name, fn) => {
    try {
      fn();
    } catch (err) {
      failures += 1;
      console.log(`FAIL ${fixture.name}: ${name}: ${err.message.split("\n")[0]}`);
    }
  };
  const off = await replay(fixture, OFF);
  const on = await replay(fixture, ON);
  const again = await replay(fixture, ON);
  const splitOnly = await replay(fixture, SPLIT_ONLY);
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
  if (fixture.verbatim) {
    check("safeguards request byte for byte", () => on.forEach(({ turn, sent }) => assert.equal(sent.body, turn.body)));
    check("safeguard_results and tool_use IDs byte for byte", () => on.forEach(({ response }) => assert.equal(response.text, SSE_REPLY)));
  }
  const price = (results, side) => inputCost(results.map(({ turn, sent }) => ({ at: turn.at, body: JSON.parse(side === "client" ? turn.body : sent.body) })), fixture.mode);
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
console.log("Input-side list-price estimates (4 characters per token, simulated prompt cache) on synthetic fixtures. Not billed amounts.");
console.log(failures ? `${failures} check(s) FAILED` : "All determinism and passthrough checks passed.");
process.exitCode = failures ? 1 : 0;
