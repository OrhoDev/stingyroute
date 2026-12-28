// Local multi-agent view: per-session and per-agent totals, and what every turn pays for its prefix.
// Read-only diagnostics held in memory. Nothing here changes a request, and no prompt text is kept.
import crypto from "node:crypto";
import { buildPrefixAnatomy } from "./prefix-diet.js";
import { fallbackPrice, priceFor } from "./pricing.js";
import { redactLogText } from "./redact.js";
import { runtimeLane } from "./runtimes.js";

export const FLEET_MAX = 50;
// The default prompt cache TTL. An agent seen within it is counted as running now.
export const ACTIVE_MS = 5 * 60 * 1000;
export const CLIFFS = [
  { id: "haiku", label: "Haiku 5.5 long-context price", tokens: 100_000 },
  { id: "claude", label: "Claude compaction zone", tokens: 200_000 },
  { id: "gpt", label: "GPT-6.2 long-context price", tokens: 272_000 },
];
// Title, summary and compaction calls share a session with a real agent but not its prefix.
const SIDE_CLASSES = new Set(["auxiliary", "compaction"]);

const rows = new Map();

export function resetFleet() {
  rows.clear();
}

const header = (headers, name) => String(headers?.[name] || "").trim();
const clean = (value, max = 80) => redactLogText(String(value || "")).slice(0, max);

function firstUserHash(history) {
  const first = (Array.isArray(history) ? history : []).find((item) => item?.role === "user");
  return first ? crypto.createHash("sha256").update(JSON.stringify(first.content ?? "")).digest("hex").slice(0, 16) : "";
}

// Claude Code identifies sessions and agents by header. Other clients are grouped by conversation.
export function fleetIdentity(headers, body) {
  const lane = runtimeLane(headers);
  if (lane) {
    const child = lane.agent !== "main";
    return { client: lane.client, session: clean(lane.session), agentId: child ? clean(lane.agent) : "", parentAgentId: clean(lane.parent), requestClass: "", agentType: "" };
  }
  const agentId = header(headers, "x-claude-code-agent-id");
  const requestClass = header(headers, "x-claude-code-request-class");
  const agentType = header(headers, "x-claude-code-agent-type");
  let session = header(headers, "x-claude-code-session-id");
  if (!session) {
    const userId = String(body?.metadata?.user_id || "");
    session = /"session_id"\s*:\s*"([^"]+)"/.exec(userId)?.[1] || /session_([0-9a-f-]{36})/.exec(userId)?.[1] || "";
  }
  const claude = Boolean(session || agentId || requestClass);
  if (!session) {
    session = String(body?.prompt_cache_key || header(headers, "x-stingy-conversation") || header(headers, "session_id") || header(headers, "session-id") || "")
      || firstUserHash(body?.input ?? body?.messages);
  }
  if (!session) return null;
  return {
    client: claude ? "claude" : "conversation",
    session: clean(session),
    agentId: clean(agentId),
    parentAgentId: clean(header(headers, "x-claude-code-parent-agent-id")),
    requestClass: clean(requestClass, 20),
    agentType: clean(agentType, 40),
  };
}

// The anatomy of a subscription request in its native Anthropic or Responses shape.
export function nativeAnatomy(body) {
  if (!Array.isArray(body?.tools) || !body.tools.length) return null;
  const system = body.system ?? body.instructions;
  const text = Array.isArray(system) ? system.map((block) => block?.text || "").filter((t) => !t.startsWith("x-anthropic-billing-header:")).join("\n") : String(system || "");
  const history = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input.filter((item) => item?.role) : [];
  // Codex groups MCP tools in a namespace.
  const tools = body.tools.flatMap((tool) => (tool?.type === "namespace" && Array.isArray(tool.tools)
    ? tool.tools.map((inner) => ({ ...inner, name: `${String(tool.name || "").replace(/__$/, "")}__${inner?.name || ""}` }))
    : [tool]));
  return buildPrefixAnatomy({ messages: [{ role: "system", content: text }, ...history], tools });
}

export function recordFleetTurn(identity, turn = {}, now = Date.now()) {
  if (!identity) return;
  const key = `${identity.session}|${identity.agentId || "main"}`;
  const row = rows.get(key) || {
    client: identity.client,
    session: identity.session,
    agentId: identity.agentId,
    parentAgentId: "",
    requestClass: "",
    agentType: "",
    model: "",
    requests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    offloaded: 0,
    costUsd: 0,
    anatomy: null,
  };
  rows.delete(key);
  rows.set(key, row);
  while (rows.size > FLEET_MAX) rows.delete(rows.keys().next().value);
  row.requests += 1;
  for (const name of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"]) row[name] += Number(turn[name]) || 0;
  if (turn.offloaded) row.offloaded += 1;
  row.costUsd += Math.max(0, Number(turn.costUsd) || 0);
  row.lastSeenMs = now;
  if (identity.parentAgentId) row.parentAgentId = identity.parentAgentId;
  if (SIDE_CLASSES.has(identity.requestClass)) return;
  if (identity.requestClass) row.requestClass = identity.requestClass;
  if (identity.agentType) row.agentType = identity.agentType;
  // An offloaded turn runs on another model, so it says nothing about this agent's own model or prefix.
  if (turn.offloaded) return;
  if (turn.model) row.model = clean(turn.model, 200);
  if (turn.anatomy?.toolsCount) row.anatomy = turn.anatomy;
}

export function cliffHeadroom(tokens) {
  return CLIFFS.map((cliff) => ({ ...cliff, headroom: cliff.tokens - tokens }));
}

// The startup cost of the newest main agent, and of all agents running now if each carries the same prefix.
export function prefixTax({ providers, runtime } = {}, now = Date.now()) {
  const newest = [...rows.values()].reverse();
  const source = newest.find((row) => row.anatomy && !row.agentId) || newest.find((row) => row.anatomy);
  if (!source) return null;
  const { anatomy } = source;
  const tokens = anatomy.turn0Tokens;
  const price = priceFor(source.model, providers) || fallbackPrice(runtime);
  const active = Math.max(1, newest.filter((row) => now - row.lastSeenMs <= ACTIVE_MS).length);
  const sections = [
    ...(anatomy.servers || []).map((server) => ({ kind: "tools", label: server.server, count: server.count, tokens: server.tokens })),
    ...(anatomy.sectionGroups || []).map((section) => ({ kind: "prompt", label: section.label, count: null, tokens: section.tokens })),
  ].sort((a, b) => b.tokens - a.tokens);
  return {
    model: source.model,
    tokens,
    cachedUsdPer100Turns: (tokens * 100 * price.cacheRead) / 1_000_000,
    activeAgents: active,
    concurrentTokens: tokens * active,
    concurrentUsdPer100Turns: (tokens * active * 100 * price.cacheRead) / 1_000_000,
    cliffs: cliffHeadroom(tokens),
    servers: anatomy.servers,
    sectionGroups: anatomy.sectionGroups,
    top: sections.slice(0, 5),
  };
}

export function fleetRows(now = Date.now()) {
  return [...rows.values()].reverse().map(({ anatomy, lastSeenMs, ...row }) => ({
    ...row,
    prefixTokens: anatomy?.turn0Tokens ?? null,
    active: now - lastSeenMs <= ACTIVE_MS,
    lastSeen: new Date(lastSeenMs).toISOString(),
  }));
}
