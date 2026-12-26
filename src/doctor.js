import { resolveApiKey } from "./config.js";
import { callOpenAI, prepareOpenAIBody } from "./adapters/openai.js";
import { callGemini } from "./adapters/gemini.js";
import { callAnthropic } from "./adapters/anthropic-up.js";
import { checkRuntimeConfigs } from "./runtime-setup.js";

function color(ok, text) {
  const code = ok ? "32" : "31";
  return `\x1b[${code}m${text}\x1b[0m`;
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
  for (const finding of checkRuntimeConfigs({ port: config.runtime?.port || 8787 })) {
    console.log(`${color(finding.level === "ok", finding.level === "ok" ? "PASS" : "WARN")} ${finding.message}`);
  }
  return rows;
}
