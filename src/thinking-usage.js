// Which thinking figures are the provider's own count and which are estimates. Read-only.
// Anthropic reports thinking_tokens, OpenAI style APIs reasoning_tokens, Gemini thoughtsTokenCount. A provider that
// reports none leaves the existing estimate from output-waste.js in place, and it is labeled as an estimate.

export const OUTPUT_DOMINATES_SHARE = 0.5;
export const OUTPUT_DOMINATES_MIN_TURNS = 3;
export const OUTPUT_DOMINATES_ADVICE = "Output is most of the estimated spend here. Check the thinking share. StingyRoute does not change effort.";

const KINDS = {
  thinking: ["thinkingExactTokens", "thinkingExactTurns"],
  reasoning: ["reasoningTokens", "reasoningTurns"],
  thought: ["thoughtTokens", "thoughtTurns"],
};
export const THINKING_COUNTERS = Object.values(KINDS).flat();

// The count one usage object carries, or null. Accepts Anthropic, Responses, Chat and Gemini shapes.
export function reportedThinking(usage) {
  const details = usage?.output_tokens_details || usage?.completion_tokens_details;
  for (const [kind, value] of [["thinking", details?.thinking_tokens], ["reasoning", details?.reasoning_tokens], ["thought", usage?.thoughtsTokenCount]]) {
    if (value != null && Number(value) >= 0) return { kind, tokens: Number(value) };
  }
  return null;
}

// Counters for one turn. `thinkingTokens` is the figure the split already settled on.
export function thinkingCounters(meter, thinkingTokens) {
  const counters = Object.fromEntries(THINKING_COUNTERS.map((name) => [name, 0]));
  const names = meter?.reportedThinking != null ? KINDS[meter.thinkingKind || "thinking"] : null;
  if (names) {
    counters[names[0]] = thinkingTokens;
    counters[names[1]] = 1;
  }
  return counters;
}

// What a row of output totals can honestly claim. A kind no provider reported is null, meaning unavailable.
export function describeThinking(row) {
  const n = (name) => Number(row?.[name] || 0);
  const exact = n("thinkingExactTokens") + n("reasoningTokens") + n("thoughtTokens");
  const exactTurns = n("thinkingExactTurns") + n("reasoningTurns") + n("thoughtTurns");
  // Totals saved before these counters existed count as estimates.
  const estimated = Math.max(0, n("thinkingTokens") - exact);
  const estimatedTurns = Math.max(0, n("turns") - exactTurns);
  return {
    source: !n("turns") ? "none" : !exactTurns ? "estimated" : estimatedTurns ? "mixed" : "exact",
    exactTurns,
    estimatedTurns,
    estimatedTokens: estimated,
    thinkingTokens: n("thinkingExactTurns") ? n("thinkingExactTokens") : null,
    reasoningTokens: n("reasoningTurns") ? n("reasoningTokens") : null,
    thoughtTokens: n("thoughtTurns") ? n("thoughtTokens") : null,
  };
}

// Advice only.
export function outputAdvice(row) {
  const dominates = row.turns >= OUTPUT_DOMINATES_MIN_TURNS && row.totalUsd > 0 && row.outputUsd / row.totalUsd > OUTPUT_DOMINATES_SHARE;
  return { outputDominates: dominates, advice: dominates ? OUTPUT_DOMINATES_ADVICE : "" };
}
