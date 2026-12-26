// MCP schema bloat diagnostics, and the request scoped view of what the client sent and what went upstream.
// Advisory only: nothing here changes a tool, a description or a request. Held in memory and bounded.
// STINGYROUTE_MCP_DIAGNOSTICS=off turns the diagnostics off.
import { AsyncLocalStorage } from "node:async_hooks";
import { observeComputerUse } from "./cu-telemetry.js";
import { fleetIdentity } from "./fleet.js";
import { estimateTokensFromText } from "./optimizer.js";
import { priceFor } from "./pricing.js";
import { redactLogText } from "./redact.js";

export const MCP_LIMITS = { lanes: 50, sessions: 200, tools: 200, servers: 40, flags: 50 };
const REJECT_STATUSES = new Set([400, 422]);

const requests = new AsyncLocalStorage();
const lanes = new Map();
const rejected = new Map();
const flagged = new Map();
let totals = emptyTotals();

function emptyTotals() {
  return { requests: 0, deferLoadingMissingUpstream: 0, toolReferenceMissingUpstream: 0, rejections: 0, fallbackAfterReject: 0 };
}

export function resetMcpBloat() {
  lanes.clear();
  rejected.clear();
  flagged.clear();
  totals = emptyTotals();
}

const enabled = () => !/^(0|off|false)$/i.test(String(process.env.STINGYROUTE_MCP_DIAGNOSTICS || ""));
const clean = (value, max = 80) => redactLogText(String(value || "")).slice(0, max);

function trim(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
}

function touch(map, key, create, max) {
  const value = map.get(key) || create();
  map.delete(key);
  map.set(key, value);
  trim(map, max);
  return value;
}

// Runs one proxied request with a place to note its bodies. The status the client got is read when it ends.
export function runWithDiagnostics(res, run) {
  const context = { headers: null, client: null, upstream: null };
  res.once("close", () => {
    try {
      observeRequest(context, res.headersSent ? res.statusCode : 0);
    } catch {
      // Diagnostics must never affect a request.
    }
    try {
      observeComputerUse(context, res.headersSent ? res.statusCode : 0);
    } catch {
      // The same for computer-use telemetry.
    }
    // Keep-warm timers inherit this context, so the bodies are let go. An aborted turn is still accounted first.
    setImmediate(() => {
      context.client = context.upstream = context.usage = null;
    });
  });
  return requests.run(context, run);
}

export const requestContext = () => requests.getStore() || null;

// The first body noted is the client's own. An offloaded turn parses it a second time.
export function noteClientRequest(headers, body) {
  const context = requests.getStore();
  if (!context || context.client || !body || typeof body !== "object") return;
  context.headers = headers;
  context.client = body;
}

// The last payload noted is the one that was answered.
export function noteUpstreamRequest(body) {
  const context = requests.getStore();
  if (context && body && typeof body === "object") context.upstream = body;
}

const mcpServerOf = (name) => /^mcp__(.+?)__/.exec(name)?.[1] || "";

function toolRow(tool, group, name, deferred) {
  const server = group || mcpServerOf(name);
  return {
    name: clean(name, 120),
    server: clean(server || "built-in", 80),
    mcp: Boolean(server),
    deferred,
    tokens: estimateTokensFromText(JSON.stringify(tool)),
  };
}

// One row per tool, in any of the Anthropic, Chat, Responses or Gemini shapes.
export function listTools(tools) {
  const rows = [];
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool || typeof tool !== "object") continue;
    const deferred = tool.defer_loading === true || tool.function?.defer_loading === true;
    const declarations = tool.functionDeclarations || tool.function_declarations;
    if (tool.type === "namespace" && Array.isArray(tool.tools)) {
      const name = String(tool.name || "").replace(/__$/, "");
      const group = mcpServerOf(`${name}__`) || name;
      for (const inner of tool.tools) rows.push(toolRow(inner, group, `${name}__${inner?.name || ""}`, deferred || inner?.defer_loading === true));
    } else if (tool.type === "mcp" || tool.type === "mcp_toolset") {
      const server = tool.server_label || tool.mcp_server_name || "mcp";
      rows.push(toolRow(tool, server, server, deferred || tool.default_config?.defer_loading === true));
    } else if (Array.isArray(declarations)) {
      for (const inner of declarations) rows.push(toolRow(inner, "", String(inner?.name || ""), false));
    } else {
      rows.push(toolRow(tool, "", String(tool.function?.name || tool.name || tool.type || ""), deferred));
    }
  }
  return rows;
}

function countReferences(value, depth = 0) {
  if (depth > 6 || !value || typeof value !== "object") return 0;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countReferences(item, depth + 1), 0);
  if (value.type === "tool_reference") return 1;
  return countReferences(value.content, depth + 1);
}

function deferralOf(body) {
  return {
    deferred: listTools(body?.tools).filter((tool) => tool.deferred).length,
    references: countReferences(body?.messages ?? body?.input),
  };
}

function serverRows(tools) {
  const servers = new Map();
  for (const tool of tools) {
    const row = servers.get(tool.server) || { server: tool.server, mcp: tool.mcp, tools: 0, deferredTools: 0, upfrontTools: 0, schemaTokens: 0, deferredTokens: 0, upfrontTokens: 0 };
    servers.set(tool.server, row);
    row.tools += 1;
    row.schemaTokens += tool.tokens;
    row[tool.deferred ? "deferredTools" : "upfrontTools"] += 1;
    row[tool.deferred ? "deferredTokens" : "upfrontTokens"] += tool.tokens;
  }
  return [...servers.values()].sort((a, b) => b.upfrontTokens - a.upfrontTokens || b.schemaTokens - a.schemaTokens).slice(0, MCP_LIMITS.servers);
}

export function observeRequest({ headers, client, upstream }, status) {
  if (!enabled() || !client) return;
  const identity = fleetIdentity(headers || {}, client);
  const tools = listTools(client.tools);
  const mcpTools = tools.filter((tool) => tool.mcp);
  const sent = deferralOf(client);
  const session = identity?.session || "";
  const agent = identity?.agentId || identity?.agentType || identity?.requestClass || "main";
  totals.requests += 1;

  // Claude Code retries without tool search after a gateway 400 or 422, which loads every MCP tool upfront.
  const before = session ? rejected.get(session) : null;
  if (before && mcpTools.length && !sent.deferred) {
    if (!flagged.has(session)) totals.fallbackAfterReject += 1;
    touch(flagged, session, () => ({ session, agent, status: before.status, rejectedUsedDeferral: before.usedDeferral, mcpTools: mcpTools.length, upfrontTokens: mcpTools.reduce((sum, tool) => sum + tool.tokens, 0), at: new Date().toISOString() }), MCP_LIMITS.flags);
  }
  if (session && REJECT_STATUSES.has(status)) {
    totals.rejections += 1;
    rejected.delete(session);
    rejected.set(session, { status, usedDeferral: sent.deferred > 0 || sent.references > 0 });
    trim(rejected, MCP_LIMITS.sessions);
  }

  let lostDefer = false;
  let lostReference = false;
  if (upstream && (sent.deferred || sent.references)) {
    const got = deferralOf(upstream);
    lostDefer = got.deferred < sent.deferred;
    lostReference = got.references < sent.references;
    if (lostDefer) totals.deferLoadingMissingUpstream += 1;
    if (lostReference) totals.toolReferenceMissingUpstream += 1;
  }

  if (!tools.length) return;
  const row = touch(lanes, `${session}|${agent}`, () => ({ session, agent, requests: 0, deferLoadingMissingUpstream: 0, toolReferenceMissingUpstream: 0 }), MCP_LIMITS.lanes);
  row.requests += 1;
  row.deferLoadingMissingUpstream += lostDefer ? 1 : 0;
  row.toolReferenceMissingUpstream += lostReference ? 1 : 0;
  row.model = clean(client.model, 200);
  row.servers = serverRows(tools);
  row.tools = [...tools].sort((a, b) => Number(a.deferred) - Number(b.deferred) || b.tokens - a.tokens).slice(0, MCP_LIMITS.tools);
  row.toolCount = tools.length;
}

// Warnings for `stingyroute doctor` and the dashboard, from the stats below.
export function mcpFindings({ totals: counts, fallbacks, lanes: rows }) {
  const findings = [];
  if (counts.deferLoadingMissingUpstream || counts.toolReferenceMissingUpstream) {
    findings.push({
      level: "warn",
      message: `Tool search fields did not reach the upstream: defer_loading on ${counts.deferLoadingMissingUpstream} requests, tool_reference on ${counts.toolReferenceMissingUpstream}. Only Anthropic providers can defer tools.`,
    });
  }
  // A session whose rejected request deferred nothing had no tool search to fall back from.
  const fellBack = fallbacks.filter((row) => row.rejectedUsedDeferral).length;
  if (fellBack) {
    findings.push({ level: "warn", message: `${fellBack} sessions sent MCP tools without deferral after a 400 or 422. Claude Code does this when a gateway rejects tool search.` });
  }
  const upfront = rows[0]?.servers.filter((server) => server.mcp && server.upfrontTokens >= 2000) || [];
  for (const server of upfront) {
    findings.push({ level: "warn", message: `MCP server ${server.server} loads ${server.upfrontTools} tools upfront, about ${server.upfrontTokens} tokens on every turn. Consider deferring or disabling it.` });
  }
  return findings;
}

export function mcpStats(providers) {
  // Newest first.
  const rows = [...lanes.values()].reverse().map((row) => {
    const upfrontMcpTokens = row.servers.filter((server) => server.mcp).reduce((sum, server) => sum + server.upfrontTokens, 0);
    const price = priceFor(row.model, providers);
    return { ...row, upfrontMcpTokens, upfrontMcpUsdPer100Turns: price ? (upfrontMcpTokens * 100 * price.cacheRead) / 1_000_000 : null };
  });
  const stats = { totals: { ...totals }, lanes: rows, fallbacks: [...flagged.values()].reverse() };
  return { ...stats, findings: mcpFindings(stats), estimated: true };
}
