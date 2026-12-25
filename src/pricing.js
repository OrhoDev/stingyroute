// List prices for turning saved tokens into an estimated dollar value, and the savings arithmetic.
// Every figure built here is an estimate at API list price, not an invoice.

// USD per 1M tokens: [input, output, cache read]. Anthropic first-party rates as of December 2026,
// plus the paid models in providers.json.example. A model that is not listed is priced at the fallback.
const TABLE = {
  "claude-fable-5-2": [8, 40, 0.2],
  "claude-mythos-5-2": [8, 40, 0.2],
  "claude-fable-5-1": [10, 50, 1],
  "claude-mythos-5-1": [10, 50, 1],
  "claude-fable-5": [10, 50, 1],
  "claude-opus-5-6": [4, 20, 0.2],
  "claude-opus-5-5": [4, 20, 0.2],
  "claude-opus-5": [5, 25, 0.5],
  "claude-opus-4-8": [5, 25, 0.5],
  "claude-opus-4-7": [5, 25, 0.5],
  "claude-opus-4-6": [5, 25, 0.5],
  "claude-sonnet-5-6": [2, 10, 0.1],
  "claude-sonnet-5-5": [2, 10, 0.1],
  "claude-sonnet-5": [2, 10, 0.2],
  "claude-sonnet-4-6": [3, 15, 0.3],
  "claude-sonnet-4-5": [3, 15, 0.3],
  "claude-haiku-5-5": [0.1, 0.5, 0.01],
  "claude-haiku-4-5": [1, 5, 0.1],
  "gpt-4.1-mini": [0.4, 1.6, 0.1],
  "deepseek-chat": [0.28, 0.42, 0.028],
};

// The same model written as "anthropic/claude-sonnet-4.5", "claude-sonnet-4-5-20250929" or "...[1m]".
export function normalizeModel(model) {
  let name = String(model || "").trim().toLowerCase().replace(/\[[^\]]*\]$/, "");
  name = name.slice(name.lastIndexOf("/") + 1).replace(/-20\d{6}$/, "");
  return name.startsWith("claude-") ? name.replaceAll(".", "-") : name;
}

function entry(input, output, cacheRead) {
  return { input, output, cacheRead };
}

function configuredPrice(model, providers) {
  for (const provider of providers || []) {
    const listed = provider.modelPrices && Object.hasOwn(provider.modelPrices, model) ? provider.modelPrices[model] : null;
    const priced = listed || (provider.model === model ? provider : null);
    const input = Number(priced?.inputCostPer1M);
    const output = Number(priced?.outputCostPer1M);
    // Zero means a free tier serves it, which says nothing about what the model costs elsewhere.
    if (input > 0 && output >= 0) return entry(input, output, Number(priced.cachedInputCostPer1M ?? input * 0.1));
  }
  return null;
}

// Null when the price is unknown. Prices in the user's own config come before the table.
export function priceFor(model, providers) {
  if (!model) return null;
  if (String(model).endsWith(":free")) return entry(0, 0, 0);
  const configured = configuredPrice(model, providers);
  if (configured) return configured;
  const name = normalizeModel(model);
  return Object.hasOwn(TABLE, name) ? entry(...TABLE[name]) : null;
}

export function fallbackPrice(runtime = {}) {
  const input = Number(runtime.shadowBillInputPer1M ?? 0.5);
  return entry(input, Number(runtime.shadowBillOutputPer1M ?? 2), input * 0.1);
}

const usd = (tokens, per1M) => ((tokens || 0) * (per1M || 0)) / 1_000_000;

// What one routed request saved. `baseline` is the price of the model the client asked for, or null.
// Free-tier and offloaded turns are compared with it (or the fallback); other turns only count what was stripped.
export function routedSavings({ rawTokens, forwardedTokens, completionTokens, costUsd, isFree, offloaded, switched, baseline, served, fallback }) {
  const stripped = Math.max(0, (rawTokens || 0) - (forwardedTokens || 0));
  const atBaseline = (price) => usd(forwardedTokens, price.input) + usd(completionTokens, price.output);
  const cheaper = Boolean(switched && baseline && (costUsd || 0) < atBaseline(baseline));
  const moved = Boolean(isFree || offloaded || cheaper);
  const price = moved ? baseline || fallback : served;
  return {
    strippedSavedUsd: usd(stripped, price.input),
    strippedPricedTokens: stripped,
    offloadedTokens: moved ? forwardedTokens || 0 : 0,
    // Negative when a paid offload target cost more than the baseline.
    offloadedSavedUsd: moved ? atBaseline(price) - (costUsd || 0) : 0,
  };
}

// List-price estimate of one reply, split so the output share is visible. `inputTokens` is uncached input only.
export function replyCost({ model, isFree, providers, fallback, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens }) {
  if (isFree) return { outputUsd: 0, totalUsd: 0 };
  const price = priceFor(model, providers) || fallback || fallbackPrice();
  const outputUsd = usd(outputTokens, price.output);
  // Cache writes are billed at 1.25x input on the short TTL.
  return { outputUsd, totalUsd: outputUsd + usd(inputTokens, price.input) + usd(cacheReadTokens, price.cacheRead) + usd(cacheWriteTokens, price.input * 1.25) };
}

export function subscriptionSavings({ model, tokensStripped, cacheReadTokens, providers, fallback }) {
  const price = priceFor(model, providers) || fallback;
  return {
    strippedSavedUsd: usd(tokensStripped, price.input),
    strippedPricedTokens: tokensStripped || 0,
    subCacheSavedUsd: usd(cacheReadTokens, price.input - price.cacheRead),
    subCachePricedTokens: cacheReadTokens || 0,
  };
}

// The two headline figures. Tokens recorded before prices were tracked are valued at the fallback.
export function savingsSummary(totals = {}, runtime = {}) {
  const fallback = fallbackPrice(runtime);
  const n = (name) => Number(totals[name] || 0);
  const stripped = n("tokensStripped") + n("claudeSubTokensStripped") + n("codexSubTokensStripped") + n("hookTokensSaved");
  const strippedUsd = n("strippedSavedUsd") + usd(Math.max(0, stripped - n("strippedPricedTokens")), fallback.input);
  const offloaded = n("offloadedTokens");
  const offloadedUsd = n("offloadedSavedUsd");
  const subRead = n("claudeSubCacheReadTokens") + n("codexSubCacheReadTokens");
  return {
    netSaved: {
      tokens: stripped + offloaded,
      usd: strippedUsd + offloadedUsd,
      strippedTokens: stripped,
      strippedUsd,
      offloadedTokens: offloaded,
      offloadedUsd,
    },
    cachePreserved: {
      tokens: n("totalCachedTokens") + subRead,
      usd: n("cacheReadSavingsUsd") + n("subCacheSavedUsd") + usd(Math.max(0, subRead - n("subCachePricedTokens")), fallback.input - fallback.cacheRead),
    },
  };
}
