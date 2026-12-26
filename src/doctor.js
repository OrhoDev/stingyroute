import net from "node:net";
import { resolveApiKey } from "./config.js";
import { callOpenAI, prepareOpenAIBody } from "./adapters/openai.js";
import { callGemini } from "./adapters/gemini.js";
import { callAnthropic } from "./adapters/anthropic-up.js";
import { checkRuntimeConfigs } from "./runtime-setup.js";

function color(ok, text) {
  const code = ok ? "32" : "31";
  return `\x1b[${code}m${text}\x1b[0m`;
}

// What is on the proxy's port: nothing, a StingyRoute, or another program. It only reads /health.
export async function checkPort(port, host = "127.0.0.1", timeoutMs = 2000) {
  const target = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.replace(/^\[|\]$/g, "");
  const open = await new Promise((resolve) => {
    const socket = net.connect({ host: target, port });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
  if (!open) return { state: "free", level: "ok", message: `Port ${port} is free. StingyRoute is not running on it.` };
  try {
    const res = await fetch(`http://${target.includes(":") ? `[${target}]` : target}:${port}/health`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json();
    const health = res.ok && body?.totals && body?.quotas && body?.budgetCaps;
    // A tunnelled StingyRoute asks for the key before it answers a request from another host.
    const locked = res.status === 401 && body?.error?.message === "Auth required for remote dashboard access";
    if (health || locked) {
      const findings = [body.mcp?.findings, body.computerUse?.findings]
        .flatMap((list) => (Array.isArray(list) ? list : []))
        .filter((item) => typeof item?.message === "string");
      return { state: "stingyroute", level: "ok", message: `Port ${port}: StingyRoute is already running there.`, findings };
    }
  } catch {
    // Not HTTP, not JSON, or no answer in time: not StingyRoute.
  }
  const next = port === 8788 ? 8789 : 8788;
  return {
    state: "other",
    level: "warn",
    message: `Port ${port} is in use by a program that does not answer like StingyRoute. Headroom's proxy also defaults to 8787. `
      + `Leave it running and pick another port: "stingyroute start --port ${next}" or set PORT=${next}, then use that port in your client settings.`,
  };
}

export async function ping(provider, timeoutMs) {
  const apiKey = resolveApiKey(provider);
  if (!apiKey) return { ok: false, ms: 0, detail: `missing ${provider.apiKeyEnv}` };
  const body = {
    model: provider.model,
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
    stream: false,
  };
  const started = Date.now();
  try {
    let result;
    if (provider.dialect === "gemini") result = await callGemini(provider, body, { apiKey, timeoutMs, stream: false });
    else if (provider.dialect === "anthropic") result = await callAnthropic(provider, body, { apiKey, timeoutMs, stream: false });
    else result = await callOpenAI(provider, prepareOpenAIBody(body, provider, {}), { apiKey, timeoutMs, stream: false });
    const ms = Date.now() - started;
    const valid = Boolean(result.json && typeof result.json === "object");
    const ok = result.status >= 200 && result.status < 300 && valid;
    return { ok, ms, detail: `HTTP ${result.status}${valid ? "" : " invalid JSON"}` };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, detail: err.message };
  }
}

async function pingTools(provider, timeoutMs) {
  const apiKey = resolveApiKey(provider);
  if (!apiKey || !provider.supportsTools) return null;
  const body = {
    model: provider.model,
    messages: [{ role: "user", content: "Call the ping tool." }],
    max_tokens: 16,
    tools: [{ type: "function", function: { name: "ping", description: "Return pong", parameters: { type: "object", properties: {} } } }],
  };
  try {
    let result;
    if (provider.dialect === "gemini") result = await callGemini(provider, body, { apiKey, timeoutMs, stream: false });
    else if (provider.dialect === "anthropic") result = await callAnthropic(provider, body, { apiKey, timeoutMs, stream: false });
    else result = await callOpenAI(provider, prepareOpenAIBody(body, provider, {}), { apiKey, timeoutMs, stream: false });
    return result.status >= 200 && result.status < 300;
  } catch {
    return false;
  }
}

export async function runDoctor(config) {
  const rows = [];
  for (const provider of config.providers) {
    if (provider.enabled === false) continue;
    const basic = await ping(provider, config.settings.requestTimeoutMs);
    const tools = basic.ok ? await pingTools(provider, config.settings.requestTimeoutMs) : null;
    rows.push({ provider, basic, tools });
    const status = color(basic.ok, basic.ok ? "PASS" : "FAIL");
    const toolNote = tools == null ? "" : tools ? " tools:PASS" : " tools:FAIL";
    console.log(`${status} ${provider.id} ${basic.ms}ms ${basic.detail}${toolNote}`);
  }
  const port = config.runtime?.port || 8787;
  const listener = await checkPort(port, config.runtime?.host);
  console.log(`${color(listener.level === "ok", listener.level === "ok" ? "PASS" : "WARN")} ${listener.message}`);
  // MCP schema and computer-use advice comes from what the running proxy has seen.
  for (const finding of [...(listener.findings || []), ...checkRuntimeConfigs({ port })]) {
    console.log(`${color(finding.level === "ok", finding.level === "ok" ? "PASS" : "WARN")} ${finding.message}`);
  }
  return rows;
}
