import { resolveApiKey } from "./config.js";
import { requestUpstream, readStream } from "./adapters/http.js";
import { loadState, reconcileRecentCost } from "./state.js";

const MAX_PENDING = 50;
const DEFAULT_DELAY_MS = 3000;
const DEFAULT_TIMEOUT_MS = 8000;

let pending = [];
let pumping = false;
let delayMs = DEFAULT_DELAY_MS;
let timeoutMs = DEFAULT_TIMEOUT_MS;
let apiBase = "https://openrouter.ai/api/v1";

export function setReconcileOptionsForTests(options = {}) {
  if (options.delayMs != null) delayMs = Number(options.delayMs);
  if (options.timeoutMs != null) timeoutMs = Number(options.timeoutMs);
  if (options.apiBase) apiBase = String(options.apiBase).replace(/\/$/, "");
  if (options.openRouterHost) openRouterHost = String(options.openRouterHost);
}

export function resetReconcileForTests() {
  pending = [];
  pumping = false;
  delayMs = DEFAULT_DELAY_MS;
  timeoutMs = DEFAULT_TIMEOUT_MS;
  apiBase = "https://openrouter.ai/api/v1";
  openRouterHost = "openrouter.ai";
}

export function pendingReconcileCount() {
  return pending.length + (pumping ? 1 : 0);
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

let openRouterHost = "openrouter.ai";

function isOpenRouterProvider(provider) {
  try {
    return new URL(String(provider?.baseUrl || "")).hostname === openRouterHost;
  } catch {
    return false;
  }
}

function hasReportedCost(usage) {
  return typeof usage?.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0 && usage?.is_byok !== true;
}

async function fetchGeneration(id, apiKey) {
  const url = `${apiBase}/generation?id=${encodeURIComponent(id)}`;
  const { res } = await requestUpstream({
    url,
    method: "GET",
    headers: { authorization: `Bearer ${apiKey}` },
    timeoutMs,
  });
  const text = await readStream(res);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.statusCode, json };
}

async function lookupGeneration(job) {
  const first = await fetchGeneration(job.generationId, job.apiKey);
  if (first.status === 404) {
    await sleep(delayMs);
    return fetchGeneration(job.generationId, job.apiKey);
  }
  return first;
}

async function runJob(job) {
  await sleep(delayMs);
  const result = await lookupGeneration(job);
  const data = result.json?.data || result.json || {};
  const total = data.total_cost;
  if (result.status < 200 || result.status >= 300) return;
  if (data.is_byok === true) return;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return;
  reconcileRecentCost(loadState(), { generationId: job.generationId, actualCost: total });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (pending.length) {
      const job = pending.shift();
      try {
        await runJob(job);
      } catch {
        // Best-effort lookup: never surface reconcile failures to the client.
      }
    }
  } finally {
    pumping = false;
  }
}

export function maybeReconcileOpenRouterCost({ config, provider, usage, generationId }) {
  try {
    if (config?.settings?.reconcileOpenRouterCosts === false) return;
    if (!provider || provider.isFree !== false) return;
    if (!isOpenRouterProvider(provider)) return;
    const id = String(generationId || usage?.id || "");
    if (!/^gen-/.test(id)) return;
    if (hasReportedCost(usage)) return;
    if (pending.length >= MAX_PENDING) return;
    const apiKey = resolveApiKey(provider);
    if (!apiKey) return;
    pending.push({ generationId: id, apiKey });
    void pump().catch(() => {});
  } catch {
    // Enqueue must never throw into the request path.
  }
}

export async function waitForReconcileForTests(timeoutMsWait = 2000) {
  const started = Date.now();
  while (pendingReconcileCount() > 0 && Date.now() - started < timeoutMsWait) {
    await sleep(20);
  }
}
