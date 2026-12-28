// Lowers effort and output length on capped side lanes (settings.laneCaps). Which lanes are capped is decided in
// aux-offload.js. This file only writes the values in the shape the serving provider takes.
import { isOpenAIUrl } from "./adapters/http.js";

const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
// output_config.effort returns 400 on older Claude models, such as Sonnet 4.5 and Haiku 4.5.
const CLAUDE_EFFORT = /claude-(opus-(4-[5-9]|[5-9])|sonnet-(4-6|[5-9])|haiku-[5-9]|fable|mythos)/i;
const OPENAI_EFFORT = /^(o[34]|gpt-[5-9])(?!.*chat)/i;

// The effort the client asked for, in any of the three request formats, or null.
export function clientEffort(body) {
  return body?.output_config?.effort ?? body?.reasoning?.effort ?? body?.reasoning_effort ?? null;
}

// The stricter of what was asked for and the cap. A value we cannot rank is left to the client.
export function lowerEffort(asked, cap) {
  if (!cap) return null;
  if (asked == null) return cap;
  const at = EFFORTS.indexOf(asked);
  if (at < 0) return null;
  return at < EFFORTS.indexOf(cap) ? asked : cap;
}

export function takesEffort(provider) {
  if (typeof provider?.supportsReasoningEffort === "boolean") return provider.supportsReasoningEffort;
  const model = String(provider?.model || "");
  if (provider?.dialect === "anthropic") return CLAUDE_EFFORT.test(model);
  return provider?.dialect === "openai" && isOpenAIUrl(provider.baseUrl) && OPENAI_EFFORT.test(model);
}

// Returns the body to send and, for Anthropic, a last step on the finished payload. `caps` is
// { effort, maxTokens, asked }, or null for every lane that is not capped.
export function applyLaneCaps(body, provider, profile, caps) {
  if (!caps) return { body };
  let next = body;
  const anthropic = provider.dialect === "anthropic";
  if (caps.maxTokens) {
    const limits = [body.max_tokens, body.max_completion_tokens].filter((value) => value != null).map(Number);
    const limit = Math.min(caps.maxTokens, ...limits);
    // Anthropic rejects a thinking budget that is not below max_tokens.
    if (!(anthropic && Number(body.thinking?.budget_tokens) >= limit)) {
      const field = body.max_completion_tokens != null || (!limits.length && isOpenAIUrl(provider.baseUrl)) ? "max_completion_tokens" : "max_tokens";
      next = { ...next, [field]: limit };
      if (field === "max_completion_tokens") delete next.max_tokens;
    }
  }
  const effort = takesEffort(provider) ? lowerEffort(caps.asked ?? profile?.defaultReasoningEffort, caps.effort) : null;
  if (!effort) return { body: next };
  if (anthropic) {
    // Claude has nothing below "low". An operator's extraBody.output_config still wins.
    const level = EFFORTS.indexOf(effort) < EFFORTS.indexOf("low") ? "low" : effort;
    return { body: next, finish: (payload) => ({ ...payload, output_config: { ...payload.output_config, effort: provider.extraBody?.output_config?.effort ?? level } }) };
  }
  return provider.dialect === "openai" ? { body: { ...next, reasoning_effort: effort } } : { body: next };
}
