// Claude requests on an API key go out as the agent wrote them, and Claude's reply comes back as Claude wrote it. The
// chat-format copy that the rest of the proxy works on serves only for limits, loop checks and cost.
import { StringDecoder } from "node:string_decoder";
import { isOpenRouterUrl } from "./adapters/http.js";
import { isCacheSafe } from "./optimizer.js";

const isClaude = (model) => /(^|\/)claude/i.test(String(model || ""));

// OpenRouter takes Claude's own format too, and its chat format has no place for much of it. So a Claude model there is
// treated like Anthropic. `native` marks a provider that gets the agent's own request: the agent asked for this Claude
// model by name (`named`), rather than for a profile that may trim.
export function claudeProvider(provider, { inbound, named = false, settings, runtime, profile, clientBody }) {
  if (inbound !== "anthropic") return provider;
  const viaOpenRouter = provider.dialect === "openai" && provider.isFree !== true && isOpenRouterUrl(provider.baseUrl) && isClaude(provider.model);
  if (!viaOpenRouter && provider.dialect !== "anthropic") return provider;
  const next = viaOpenRouter ? { ...provider, dialect: "anthropic", viaOpenRouter: true, supportsVision: true } : provider;
  // These settings ask for a changed request, so they keep the rebuilt one.
  const rewrites = !named
    || !isClaude(provider.model)
    || (provider.stripFields || []).length > 0
    || profile?.compression === "aggressive"
    || (profile?.visionOffload || "off") !== "off"
    || (profile?.outputStyle || "off") !== "off"
    || settings?.sessionLedgerInject === true
    || settings?.lineDedup === true
    || !isCacheSafe(clientBody, provider, settings, runtime);
  return rewrites ? next : { ...next, native: true };
}

// The agent's request with only what the proxy must set: the model, a lower output limit, and the automatic cache marker.
export function nativePayload(clientBody, provider, { maxTokens, autoCache }) {
  const limits = [clientBody.max_tokens, maxTokens, provider.maxOutputTokens].map(Number).filter((value) => value > 0);
  return {
    ...clientBody,
    model: provider.model,
    ...(limits.length ? { max_tokens: Math.min(...limits) } : {}),
    ...(autoCache ? { cache_control: { type: "ephemeral" } } : {}),
    ...(provider.extraBody || {}),
  };
}

const PLAIN = new Set(["text", "tool_use", "tool_result", "thinking", "redacted_thinking"]);

// A stand-in for a request the chat format cannot hold, such as one with a PDF. Good enough to measure and to check for
// loops, and never sent.
export function plainView(body) {
  const blocks = (content) => (Array.isArray(content)
    ? content.filter(Boolean).map(({ cache_control: _mark, ...block }) => {
      if (!PLAIN.has(block.type)) return { type: "text", text: `[${block.type || "content"} ${JSON.stringify(block).length}]` };
      return block.type === "tool_result" ? { ...block, content: blocks(block.content) } : block;
    })
    : content);
  return { ...body, messages: (body.messages || []).map((message) => ({ ...message, content: blocks(message.content) })) };
}

const TOOL_START = /^data:.*"type"\s*:\s*"tool_use"/m;

// Hands a streamed reply on while it arrives. An agent acts on a tool call, so everything from the first tool call on
// waits until the loop check has seen the whole reply. Nothing goes out before `message_start`: until then another
// provider can still take over.
export class LiveReply {
  constructor(res) {
    this.res = res;
    this.decoder = new StringDecoder("utf8");
    this.rest = "";
    this.waiting = [];
    this.started = false;
    this.holding = false;
    this.open = -1;
    this.blocks = 0;
  }

  push(piece) {
    this.rest += this.decoder.write(piece);
    const frames = this.rest.split(/(?<=\r?\n\r?\n)/);
    this.rest = /\r?\n\r?\n$/.test(frames.at(-1)) ? "" : frames.pop();
    for (const frame of frames) this.frame(frame);
  }

  frame(text) {
    const starts = text.includes("content_block_start");
    if (starts && TOOL_START.test(text)) this.holding = true;
    if (this.holding || (!this.started && !text.includes("message_start"))) return void this.waiting.push(text);
    if (!this.started) {
      this.started = true;
      this.res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      this.flush();
    }
    if (starts) this.open = this.blocks++;
    if (text.includes("content_block_stop")) this.open = -1;
    this.write(text);
  }

  write(text) {
    if (text && !this.res.destroyed && !this.res.writableEnded) this.res.write(text);
  }

  flush() {
    this.write(this.waiting.join(""));
    this.waiting = [];
  }

  finish() {
    this.flush();
    this.write(this.rest);
    this.res.end();
  }

  // Ends the reply with `message` in place of the tool calls that were held back.
  block(message) {
    const events = [
      ...(this.open >= 0 ? [{ type: "content_block_stop", index: this.open }] : []),
      { type: "content_block_start", index: this.blocks, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: this.blocks, delta: { type: "text_delta", text: message } },
      { type: "content_block_stop", index: this.blocks },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
      { type: "message_stop" },
    ];
    this.write(events.map(sse).join(""));
    this.res.end();
  }

  fail(message) {
    this.write(sse({ type: "error", error: { type: "api_error", message } }));
    this.res.end();
  }
}

const sse = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
