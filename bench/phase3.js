// Turns the data files under test/fixtures/phase3/ into replayable sessions, so npm run bench measures each Phase 3
// feature by itself. Line dedup and split caching stay off here: "on" only adds the switch a fixture names.
import assert from "node:assert/strict";
import { TOOLS, claudeBody, claudeHeaders, claudeSystem } from "./fixtures.js";

const ALONE = { lineDedup: false, cacheBoosters: { anthropicSystemSplit: false, anthropicSystemSplitPassthrough: false } };
const READ_BLOB = { name: "mcp__stingyroute__read_blob", description: "Read a saved output.", input_schema: { type: "object", properties: { id: { type: "string" } } } };

const use = (id, name, input) => ({ role: "assistant", content: [{ type: "tool_use", id, name, input }] });
const result = (id, content) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] });

function session(name, messages, { at, lane = "main", headers = {}, tools = TOOLS }) {
  return { at, lane: `${name}:${lane}`, headers: claudeHeaders(`bench-${name}`, headers), body: claudeBody({ system: claudeSystem(1), messages, extra: { tools } }) };
}

// Workload O: the output arrives on turn 1 and is resent on every later turn. In the Gradle and MCP
// sessions the agent also asks for the raw text back once, so the cost of a retrieval is part of the result.
function arrivalFixture(item) {
  const name = `o-${item.name}`;
  const tools = [...TOOLS, READ_BLOB, ...(item.command ? [] : [{ name: item.tool, description: "List records.", input_schema: { type: "object" } }])];
  const history = [{ role: "user", content: "Get this passing." }, use("toolu_o_0", item.tool, item.command ? { command: item.command } : {}), result("toolu_o_0", item.output)];
  const turns = [session(name, [...history], { at: 0, tools })];
  if (item.name === "gradle" || item.name === "mcp-records") {
    const page = item.output.split("\n").slice(0, 80).join("\n").slice(0, 8000);
    history.push(use("toolu_o_blob", READ_BLOB.name, { id: "blob" }), result("toolu_o_blob", page));
    turns.push(session(name, [...history], { at: 20, tools }));
  }
  for (let step = 1; step <= 6; step += 1) {
    history.push(use(`toolu_o_${step}`, "Bash", { command: `git status --short ${step}` }), result(`toolu_o_${step}`, ` M src/step-${step}.js`));
    turns.push(session(name, [...history], { at: 20 + step * 20, tools }));
  }
  return { name, phase3: "O", mode: "claude-sub", on: ALONE, off: ALONE, onEnv: { STINGYROUTE_ARRIVAL_FILTERS: "1" }, offEnv: { STINGYROUTE_ARRIVAL_FILTERS: "0" }, turns };
}

// Workload M: each lane repeats its idle pattern three times, because the advisor needs history before it acts.
const LANE_HEADERS = { main: {}, subagent: { "x-claude-code-agent-id": "a1" }, scheduled: { "x-stingyroute-role": "heartbeat" } };

function laneFixture(lane) {
  const name = `m-${lane.name}`;
  const history = [{ role: "user", content: "Start." }];
  const turns = [session(name, [...history], { at: 0, headers: LANE_HEADERS[lane.kind] })];
  let at = 0;
  [...lane.gapsMin, ...lane.gapsMin, ...lane.gapsMin].forEach((gap, i) => {
    at += gap * 60;
    history.push({ role: "assistant", content: [{ type: "text", text: `Step ${i} done.` }] }, { role: "user", content: `Continue with step ${i + 1}.` });
    turns.push(session(name, [...history], { at, headers: LANE_HEADERS[lane.kind] }));
  });
  return { name, phase3: "M", mode: "claude-sub", on: ALONE, off: ALONE, onEnv: { STINGYROUTE_TTL_APPLY: "1" }, offEnv: { STINGYROUTE_TTL_APPLY: "0" }, turns };
}

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const dollars = (value) => `$${value.toFixed(4)}`;

// Workload N changes no bytes. Its fixtures check that, and that the figures read back match the upstream's usage.
function diagnosticFixture(kind, data) {
  const base = { name: `n-${kind}`, phase3: "N", mode: "claude-sub", on: ALONE, off: ALONE };
  const headers = claudeHeaders(`bench-n-${kind}`);
  const turn = (body) => [{ at: 0, lane: `n-${kind}:main`, headers, body: JSON.stringify(body) }];
  const exact = (results) => results.forEach(({ turn: { body }, sent }) => assert.equal(sent.body, body, "request changed"));
  if (kind === "thinking-stream") {
    const text = data.events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const body = JSON.parse(claudeBody({ system: claudeSystem(1), messages: [{ role: "user", content: "Think it over." }] }));
    return { ...base, reply: { type: "text/event-stream", text }, turns: turn(body), verify(results) {
      exact(results);
      assert.equal(results[0].response.text, text, "stream changed");
      const { totals } = results.stats.output;
      const { usage } = data.events.findLast((event) => event.type === "message_delta");
      assert.equal(totals.thinking.source, "exact");
      assert.equal(totals.thinking.thinkingTokens, usage.output_tokens_details.thinking_tokens);
      return `N, thinking: ${totals.thinking.thinkingTokens} of ${totals.outputTokens} output tokens counted exactly from the final message_delta, stream and pings unchanged`;
    } };
  }
  if (kind === "tool-turns") {
    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = data.usage;
    const reply = { type: "message", content: [], usage: { input_tokens: inputTokens, cache_read_input_tokens: cacheReadTokens, cache_creation_input_tokens: cacheWriteTokens, output_tokens: outputTokens } };
    const body = { model: "claude-sonnet-5-6", max_tokens: 64, system: claudeSystem(1), messages: data.messages };
    return { ...base, reply: { type: "application/json", text: JSON.stringify(reply) }, turns: turn(body), verify(results) {
      exact(results);
      const { totals, topTools } = results.stats.toolCost;
      near(topTools.reduce((sum, row) => sum + row.totalUsd, 0), totals.totalUsd);
      near(totals.totalUsd, (inputTokens * 2 + cacheReadTokens * 0.1 + cacheWriteTokens * 2.5 + outputTokens * 10) / 1e6);
      return `N, tool cost: ${topTools.map((row) => `${row.name} ${dollars(row.totalUsd)}`).join(" + ")} = request cost ${dollars(totals.totalUsd)}`;
    } };
  }
  return { ...base, turns: turn({ ...data, system: claudeSystem(1) }), verify(results) {
    exact(results);
    const { lanes: [lane], totals } = results.stats.mcp;
    assert.equal(totals.deferLoadingMissingUpstream + totals.toolReferenceMissingUpstream, 0);
    return `N, MCP schemas: ${lane.servers.filter((row) => row.mcp).map((row) => `${row.server} ${row.deferredTools} deferred / ${row.upfrontTools} upfront`).join(", ")}, tools forwarded unchanged`;
  } };
}

// `name` is the path below test/fixtures/phase3/, `items` the parsed file as an array. Unknown shapes give [].
export function phase3Fixture(name, items) {
  const [group, file] = String(name).replaceAll("\\", "/").split("/");
  if (group === "o" && items.every((item) => typeof item?.output === "string" && item.tool)) return items.map(arrivalFixture);
  if (group === "m" && items.every((item) => Array.isArray(item?.gapsMin) && LANE_HEADERS[item.kind])) return items.map(laneFixture);
  const kind = String(file || "").replace(/\.json$/, "");
  if (group === "n" && ["thinking-stream", "tool-turns", "mcp-request"].includes(kind)) return items.map((item) => diagnosticFixture(kind, item));
  return [];
}
