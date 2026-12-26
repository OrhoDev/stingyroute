// Claude Code auto mode. A request carrying `safeguards`, or one of the client's own fallback classifier requests,
// only means something to a Claude model on Anthropic's API, so it is never offloaded or translated.
// Protocol: https://code.claude.com/docs/en/llm-gateway-protocol

export function carriesSafeguards(body) {
  return Boolean(body) && typeof body === "object" && Object.hasOwn(body, "safeguards");
}

export function isFallbackCheck(body) {
  const userId = body?.metadata?.user_id;
  if (typeof userId !== "string" || !userId.includes("fallback_check")) return false;
  try {
    return Number(JSON.parse(userId)?.fallback_check) === 1;
  } catch {
    return /"fallback_check"\s*:\s*1\b/.test(userId);
  }
}

// "" means the request may be routed like any other.
export function guardedReason(body) {
  if (carriesSafeguards(body)) return "safeguards";
  return isFallbackCheck(body) ? "fallback_check" : "";
}

// Names the field, so Claude Code can tell what was refused.
export function guardedMessage(reason) {
  const field = reason === "safeguards" ? "safeguards" : "metadata.user_id fallback_check";
  return `${field}: StingyRoute only sends this request to a Claude model on Anthropic's API, and this route cannot do that. Use the Claude subscription passthrough, or enable an Anthropic provider with a key and request a claude- model on /v1/messages.`;
}

// Whether a response, or one streamed event of it, carries the server's review.
export function hasSafeguardResults(payload) {
  return [payload, payload?.delta, payload?.message].some((part) => part && typeof part === "object" && part.safeguard_results != null);
}
