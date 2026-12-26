// List prices for turning saved tokens into an estimated dollar value, and the savings arithmetic.
// Every figure built here is an estimate at API list price, not an invoice.

// USD per 1M tokens: [input, output, cache read]. List prices read on December 26, 2026,
// plus the paid models in providers.json.example.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
// OpenAI, Standard tier: https://developers.openai.com/api/docs/pricing
// Gemini, Standard tier: https://ai.google.dev/gemini-api/docs/pricing (cache writes are free until January 12, 2027)
// A model that is not listed is priced at the fallback.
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
  "gpt-6.3-astra": [8, 40, 0.4],
  "gpt-6.2-sol": [2, 10, 0.1],
  "gpt-6.1-terra": [1, 5, 0.05],
  "gpt-6-luna": [0.1, 0.5, 0.01],
  "gemini-4-carbon": [4, 20, 0.2],
  "gemini-4-neon": [3, 15, 0.15],
  "gemini-helium": [1.5, 7.5, 0.075],
  "gemini-4-hydrogen": [1.5, 7.5, 0.075],
  "gpt-4.1-mini": [0.4, 1.6, 0.1],
  "deepseek-chat": [0.28, 0.42, 0.028],
};

// Cache write rates as multiples of base input.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
// https://developers.openai.com/api/docs/guides/prompt-caching
const CLAUDE_WRITES = { write5m: 1.25, write1h: 2 };
const GPT_WRITES = { write30m: 1.25, write12h: 2.5 };

// Long-prompt tiers. The whole request is billed at the higher rates once the prompt, cached tokens included, passes
// the threshold. `input` also multiplies cache reads and writes.
const HAIKU_TIER = { above: 100_000, input: 5, output: 5 };
const GPT_TIER = { above: 272_000, input: 2, output: 1.5 };
const TIERS = {
  "claude-haiku-5-5": HAIKU_TIER,
  "gpt-6.3-astra": GPT_TIER,
  "gpt-6.2-sol": GPT_TIER,
  "gpt-6.1-terra": GPT_TIER,
  "gpt-6-luna": GPT_TIER,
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

// The tier of a model in the field names the router's cost estimate reads, or {} when it has none.
export function longContextDefaults(model) {
  const name = normalizeModel(model);
  if (!Object.hasOwn(TIERS, name)) return {};
  const tier = TIERS[name];
  return { longContextThreshold: tier.above, longContextInputMultiplier: tier.input, longContextOutputMultiplier: tier.output };
}

// Every rate of a known model for a prompt of `promptTokens`, or null. `write` is the short-TTL cache write.
export function rateCard(model, providers, promptTokens = 0) {
  const base = priceFor(model, providers);
  if (!base) return null;
  const name = normalizeModel(model);
  const tier = Object.hasOwn(TIERS, name) && promptTokens > TIERS[name].above ? TIERS[name] : null;
  const input = base.input * (tier?.input ?? 1);
  const card = {
    input,
    output: base.output * (tier?.output ?? 1),
    cacheRead: base.cacheRead * (tier?.input ?? 1),
    write: input,
    longContext: Boolean(tier),
  };
  const writes = name.startsWith("claude-") ? CLAUDE_WRITES : /^gpt-(5\.[6-9]|[6-9])/.test(name) ? GPT_WRITES : null;
  if (writes) {
    for (const [field, multiple] of Object.entries(writes)) card[field] = input * multiple;
    card.write = card.write5m ?? card.write30m;
  }
  return card;
}

// The values config.js uses when nothing is set, and older .env files carry. Anything else was set on purpose.
const PLACEHOLDER = { input: 0.5, output: 2 };

function shadowOverride(runtime) {
  return Number(runtime.shadowBillInputPer1M ?? PLACEHOLDER.input) !== PLACEHOLDER.input
    || Number(runtime.shadowBillOutputPer1M ?? PLACEHOLDER.output) !== PLACEHOLDER.output;
}

// How /api/stats and the CLI describe the Shadow Bill. The flat rates apply to every model only when the user set them,
// and otherwise only to models with no known price.
export function shadowBasis(runtime = {}) {
  const flat = fallbackPrice(runtime);
  const override = shadowOverride(runtime);
  return {
    basis: override ? "override" : "model",
    inputPer1M: override ? flat.input : null,
    outputPer1M: override ? flat.output : null,
    fallbackInputPer1M: flat.input,
    fallbackOutputPer1M: flat.output,
    label: override ? "your SHADOW_BILL rates" : "each model's list price; models with no known price are estimated at the fallback rate",
  };
}

// The bill without StingyRoute. `rawTokens` is the prompt the client sent, split between uncached input, cache read
// and cache write in the proportions the provider reported. `basis` says how far the figure can be trusted:
// "model" is that model's list price, "override" the user's own shadow rates, "fallback" an estimate for a model
// with no known price.
export function shadowFor({ runtime = {}, providers, model, rawTokens = 0, promptTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0 }) {
  const total = rawTokens || promptTokens;
  const card = shadowOverride(runtime) ? null : rateCard(model, providers, total);
  if (!card) {
    const flat = fallbackPrice(runtime);
    return { usd: usd(total, flat.input) + usd(outputTokens, flat.output), basis: shadowOverride(runtime) ? "override" : "fallback" };
  }
  return { usd: inputAt(card, total, { promptTokens, cacheReadTokens, cacheWriteTokens }) + usd(outputTokens, card.output), basis: "model" };
}

// `tokens` of input at a rate card, split the way the provider split the prompt it actually saw.
function inputAt(card, tokens, { promptTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = {}) {
  const scale = promptTokens > 0 ? tokens / promptTokens : 0;
  const read = Math.min(tokens, cacheReadTokens * scale);
  const write = Math.min(tokens - read, cacheWriteTokens * scale);
  return usd(tokens - read - write, card.input) + usd(read, card.cacheRead) + usd(write, card.write ?? card.input);
}

// Stripped tokens would have been resent on every turn, so most of them would have been cache reads. With the
// provider's split they are priced in the same proportions as the rest of the prompt, not at full input.
function strippedUsd(tokens, price, parts) {
  return parts?.promptTokens > 0 && price.cacheRead !== undefined ? inputAt(price, tokens, parts) : usd(tokens, price.input);
}

// What one routed request saved. `baseline` is the price of the model the client asked for, or null.
// Free-tier and offloaded turns are compared with it (or the fallback); other turns only count what was stripped.
export function routedSavings({ rawTokens, forwardedTokens, completionTokens, costUsd, isFree, offloaded, switched, baseline, served, fallback, parts }) {
  const stripped = Math.max(0, (rawTokens || 0) - (forwardedTokens || 0));
  // The provider's billed prompt size beats our estimate of what was forwarded.
  const sent = parts?.promptTokens || forwardedTokens || 0;
  // With the provider's cache split, a known baseline is not charged full input for tokens it would have read from cache.
  const atBaseline = (price) => usd(completionTokens, price.output)
    + (parts && price.cacheRead !== undefined && price.write !== undefined ? inputAt(price, sent, parts) : usd(sent, price.input));
  const cheaper = Boolean(switched && baseline && (costUsd || 0) < atBaseline(baseline));
  const moved = Boolean(isFree || offloaded || cheaper);
  const price = moved ? baseline || fallback : served;
  return {
    strippedSavedUsd: strippedUsd(stripped, price, parts),
    strippedPricedTokens: stripped,
    offloadedTokens: moved ? sent : 0,
    // Negative when a paid offload target cost more than the baseline.
    offloadedSavedUsd: moved ? atBaseline(price) - (costUsd || 0) : 0,
  };
}

// The rates one reply was billed at, long-prompt tier included. An unknown model gets the fallback.
export function replyRates({ model, isFree, providers, fallback, inputTokens, cacheReadTokens, cacheWriteTokens }) {
  if (isFree) return { input: 0, output: 0, cacheRead: 0, write: 0, write1h: 0 };
  const prompt = [inputTokens, cacheReadTokens, cacheWriteTokens].reduce((sum, value) => sum + Math.max(0, Number(value) || 0), 0);
  const card = rateCard(model, providers, prompt);
  if (card) return { ...card, write1h: card.write1h ?? card.write };
  const flat = fallback || fallbackPrice();
  return { ...flat, write: flat.input * 1.25, write1h: flat.input * 2 };
}

// List-price estimate of one reply by token class. `inputTokens` is uncached input only, and `cacheWrite1hTokens` is
// the part of `cacheWriteTokens` written with the 1h TTL.
export function replyParts(turn) {
  const rates = replyRates(turn);
  const count = (value) => Math.max(0, Number(value) || 0);
  const hour = Math.min(count(turn.cacheWriteTokens), count(turn.cacheWrite1hTokens));
  const parts = {
    inputUsd: usd(count(turn.inputTokens), rates.input),
    cacheReadUsd: usd(count(turn.cacheReadTokens), rates.cacheRead),
    cacheWriteUsd: usd(count(turn.cacheWriteTokens) - hour, rates.write) + usd(hour, rates.write1h),
    outputUsd: usd(count(turn.outputTokens), rates.output),
  };
  return { ...parts, totalUsd: parts.inputUsd + parts.cacheReadUsd + parts.cacheWriteUsd + parts.outputUsd };
}

export function replyCost(turn) {
  const { outputUsd, totalUsd } = replyParts(turn);
  return { outputUsd, totalUsd };
}

export function subscriptionSavings({ model, tokensStripped, inputTokens = 0, cacheReadTokens, cacheWriteTokens = 0, providers, fallback }) {
  const promptTokens = inputTokens + (cacheReadTokens || 0) + cacheWriteTokens;
  const price = rateCard(model, providers, promptTokens) || fallback;
  return {
    strippedSavedUsd: strippedUsd(tokensStripped || 0, price, { promptTokens, cacheReadTokens, cacheWriteTokens }),
    strippedPricedTokens: tokensStripped || 0,
    subCacheSavedUsd: usd(cacheReadTokens, price.input - price.cacheRead),
    subCachePricedTokens: cacheReadTokens || 0,
  };
}

// The two headline figures. Tokens recorded before prices were tracked are valued at the fallback.
// Net savings subtract what keep-warm pings cost and what read_blob results cost when they arrived.
export function savingsSummary(totals = {}, runtime = {}) {
  const fallback = fallbackPrice(runtime);
  const n = (name) => Number(totals[name] || 0);
  const stripped = n("tokensStripped") + n("claudeSubTokensStripped") + n("codexSubTokensStripped") + n("hookTokensSaved");
  const strippedUsd = n("strippedSavedUsd") + usd(Math.max(0, stripped - n("strippedPricedTokens")), fallback.input);
  const offloaded = n("offloadedTokens");
  const offloadedUsd = n("offloadedSavedUsd");
  const subRead = n("claudeSubCacheReadTokens") + n("codexSubCacheReadTokens");
  const pingUsd = n("keepWarmSpendUsd");
  const retrievalUsd = n("retrievalUsd");
  // Anything not priced from a known model or the user's own rates, older history included, is an estimate.
  const shadowEstimatedUsd = Math.max(0, n("shadowBillUsd") - n("shadowModelUsd") - n("shadowOverrideUsd"));
  return {
    shadowBill: {
      usd: n("shadowBillUsd"),
      estimatedUsd: shadowEstimatedUsd,
      label: shadowEstimatedUsd > 1e-9 ? "includes estimates at the fallback rate" : "list price",
    },
    netSaved: {
      tokens: stripped + offloaded,
      usd: strippedUsd + offloadedUsd - pingUsd - retrievalUsd,
      keepWarmPingUsd: pingUsd,
      retrievalUsd,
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
