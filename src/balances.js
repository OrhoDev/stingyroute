import { resolveApiKey } from "./config.js";
import { requestUpstream, readStream, isOpenRouterUrl } from "./adapters/http.js";

const CACHE_MS = 60_000;
let cache = { at: 0, payload: null };
let apiBase = "https://openrouter.ai/api/v1";
let cacheMs = CACHE_MS;
let openRouterHost = "openrouter.ai";

export function setBalanceOptionsForTests(options = {}) {
  if (options.apiBase) apiBase = String(options.apiBase).replace(/\/$/, "");
  if (options.cacheMs != null) cacheMs = Number(options.cacheMs);
  if (options.openRouterHost) openRouterHost = String(options.openRouterHost);
}

export function resetBalancesForTests() {
  cache = { at: 0, payload: null };
  apiBase = "https://openrouter.ai/api/v1";
  cacheMs = CACHE_MS;
  openRouterHost = "openrouter.ai";
}

export function invalidateBalanceCache() {
  cache = { at: 0, payload: null };
}

function openRouterProvider(config) {
  return (config.providers || []).find((provider) => {
    if (!provider || provider.enabled === false) return false;
    if (isOpenRouterUrl(provider.baseUrl)) return true;
    try {
      return new URL(String(provider.baseUrl || "")).hostname === openRouterHost;
    } catch {
      return false;
    }
  }) || null;
}

function unavailable() {
  return { error: "unavailable" };
}

async function fetchCredits(apiKey) {
  const { res } = await requestUpstream({
    url: `${apiBase}/credits`,
    method: "GET",
    headers: { authorization: `Bearer ${apiKey}` },
    timeoutMs: 8000,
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

export async function readOpenRouterBalance(config) {
  const now = Date.now();
  if (cache.payload && now - cache.at < cacheMs) return cache.payload;
  const provider = openRouterProvider(config);
  if (!provider || provider.enabled === false) {
    const payload = unavailable();
    cache = { at: now, payload };
    return payload;
  }
  const apiKey = resolveApiKey(provider);
  if (!apiKey) {
    const payload = unavailable();
    cache = { at: now, payload };
    return payload;
  }
  try {
    const result = await fetchCredits(apiKey);
    if (result.status === 403 || result.status < 200 || result.status >= 300) {
      const payload = unavailable();
      cache = { at: now, payload };
      return payload;
    }
    const data = result.json?.data || result.json || {};
    const totalCreditsUsd = Number(data.total_credits);
    const totalUsageUsd = Number(data.total_usage);
    if (!Number.isFinite(totalCreditsUsd) || !Number.isFinite(totalUsageUsd)) {
      const payload = unavailable();
      cache = { at: now, payload };
      return payload;
    }
    const payload = {
      openrouter: {
        remainingUsd: totalCreditsUsd - totalUsageUsd,
        totalCreditsUsd,
        totalUsageUsd,
        fetchedAt: new Date(now).toISOString(),
      },
    };
    cache = { at: now, payload };
    return payload;
  } catch {
    const payload = unavailable();
    cache = { at: now, payload };
    return payload;
  }
}
