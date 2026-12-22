import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const VOLATILE_LINE = /^(Current time:|Current date:|Local time:|Timestamp:|Session ID:|Request ID:)/;
const THINK_BLOCK = /<think>[\s\S]*?<\/think>/gi;
const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{16,}/g,
  /sk-or-v1-[A-Za-z0-9]{16,}/g,
  /sk-[A-Za-z0-9_-]{16,}/g,
  /gsk_[A-Za-z0-9]{16,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
  /vaaya_sk_[A-Za-z0-9_-]{12,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /Authorization:\s*Bearer\s+[A-Za-z0-9._\-+/=]{20,}/gi,
];

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
  return out;
}

export function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.text) return part.text;
      return "";
    })
    .join("\n");
}

function mapTextContent(content, fn) {
  if (typeof content === "string") return fn(content);
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (typeof part === "string") return fn(part);
    if (part && typeof part === "object" && typeof part.text === "string") {
      return { ...part, text: fn(part.text) };
    }
    return part;
  });
}

export function alignTools(tools) {
  if (!Array.isArray(tools)) return tools;
  return tools
    .map((tool) => {
      const copy = cloneJson(tool);
      if (copy?.function?.parameters) copy.function.parameters = sortKeysDeep(copy.function.parameters);
      if (copy?.parameters) copy.parameters = sortKeysDeep(copy.parameters);
      return copy;
    })
    .sort((a, b) => {
      const an = a?.function?.name || a?.name || "";
      const bn = b?.function?.name || b?.name || "";
      return an.localeCompare(bn);
    });
}

function extractVolatile(text) {
  const kept = [];
  const moved = [];
  for (const line of String(text).split("\n")) {
    if (VOLATILE_LINE.test(line.trim())) moved.push(line);
    else kept.push(line);
  }
  return { kept: kept.join("\n"), moved };
}

function appendRuntime(message, lines) {
  if (!lines.length) return message;
  const block = `[Runtime Context]\n${lines.join("\n")}`;
  if (typeof message.content === "string" || message.content == null) {
    const base = message.content || "";
    return { ...message, content: base ? `${base}\n\n${block}` : block };
  }
  if (Array.isArray(message.content)) {
    return { ...message, content: [...message.content, { type: "text", text: block }] };
  }
  return message;
}

export function relocateVolatileSystem(messages, settings = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const moved = [];
  const next = messages.map((msg) => {
    if (msg?.role !== "system" && msg?.role !== "developer") return msg;
    if (typeof msg.content === "string") {
      const { kept, moved: found } = extractVolatile(msg.content);
      moved.push(...found);
      return { ...msg, content: kept };
    }
    if (Array.isArray(msg.content)) {
      const content = msg.content.map((part) => {
        if (part && typeof part.text === "string") {
          const { kept, moved: found } = extractVolatile(part.text);
          moved.push(...found);
          return { ...part, text: kept };
        }
        return part;
      });
      return { ...msg, content };
    }
    return msg;
  });
  if (!moved.length) return next;
  const last = next[next.length - 1];
  if (last?.role === "user") {
    next[next.length - 1] = appendRuntime(last, moved);
    return next;
  }
  if (last?.role === "tool") {
    if (settings.safeTrailingRuntimeNote) {
      next.push({ role: "user", content: `[Runtime Context]\n${moved.join("\n")}` });
      return next;
    }
    return messages;
  }
  if (last) next[next.length - 1] = appendRuntime(last, moved);
  return next;
}

export function redactSecrets(text) {
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED_SECRET]");
  }
  return out;
}

function minifyJsonIfPossible(text) {
  const trimmed = String(text).trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return text;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") return JSON.stringify(parsed);
  } catch {
    return text;
  }
  return text;
}

function slimAggressive(text) {
  let out = String(text);
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  out = out.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "");
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  out = out.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, "[image-data-removed]");
  out = out.replace(/[ \t]+$/gm, "");
  out = out.replace(/\n{3,}/g, "\n\n");
  return minifyJsonIfPossible(out);
}

function spillBlob(raw, blobDir) {
  const id = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
  fs.mkdirSync(blobDir, { recursive: true });
  const file = path.join(blobDir, `${id}.txt`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, raw);
  return id;
}

function compressToolText(text, compression) {
  if (compression === "off") return text;
  if (compression === "light") return minifyJsonIfPossible(text);
  return slimAggressive(text);
}

function stripThinking(messages) {
  return messages.map((msg) => {
    if (msg?.role !== "assistant") return msg;
    const next = { ...msg };
    delete next.reasoning_content;
    if (typeof next.content === "string") next.content = next.content.replace(THINK_BLOCK, "").trim();
    else if (Array.isArray(next.content)) {
      next.content = next.content.map((part) =>
        part && typeof part.text === "string" ? { ...part, text: part.text.replace(THINK_BLOCK, "").trim() } : part,
      );
    }
    return next;
  });
}

function asContentBlocks(content) {
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? { type: "text", text: part } : { ...part }));
  return [{ type: "text", text: content == null ? "" : String(content) }];
}

function attachCacheControl(messages) {
  const next = messages.map((msg) => ({ ...msg }));
  const systemIdx = next.findIndex((m) => m.role === "system" || m.role === "developer");
  if (systemIdx >= 0) {
    const blocks = asContentBlocks(next[systemIdx].content);
    if (blocks.length) blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
    next[systemIdx] = { ...next[systemIdx], content: blocks };
  }
  if (next.length >= 2) {
    const idx = next.length - 2;
    const blocks = asContentBlocks(next[idx].content);
    if (blocks.length) blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
    next[idx] = { ...next[idx], content: blocks };
  }
  return next;
}

function stripCacheControl(value) {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "cache_control") continue;
    out[key] = stripCacheControl(child);
  }
  return out;
}

function promptTokenEstimate(body) {
  return estimateTokensFromText(JSON.stringify({ messages: body.messages, tools: body.tools, system: body.system }));
}

export function optimizeRequest(input, provider, settings, profile, runtime = {}) {
  const body = cloneJson(input);
  const compression = profile?.compression || "aggressive";
  const blobDir = runtime.blobSpilloverDir || path.join(process.cwd(), "blobs");
  const rawTokens = promptTokenEstimate(body);

  if (Array.isArray(body.tools)) body.tools = alignTools(body.tools);
  if (Array.isArray(body.messages)) {
    body.messages = relocateVolatileSystem(body.messages, settings);
    body.messages = stripThinking(body.messages);
  }

  const redact = Boolean(settings.redactSecretsOnFreeTiers && provider?.mayLogOrTrain && provider?.isFree);
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((msg) => {
      if (!redact) return msg;
      if (msg.role === "tool" || msg.role === "user") {
        return { ...msg, content: mapTextContent(msg.content, redactSecrets) };
      }
      return msg;
    });
  }

  if (Array.isArray(body.messages) && compression !== "off") {
    const toolIndexes = [];
    body.messages.forEach((msg, i) => {
      if (msg.role === "tool") toolIndexes.push(i);
    });
    const keep = settings.keepRecentToolMessages ?? 2;
    const truncationMode = settings.historyTruncation || "free-only";
    const allowOlderTruncation =
      truncationMode === "always" || (truncationMode === "free-only" && provider?.isFree);

    body.messages = body.messages.map((msg, index) => {
      if (msg.role !== "tool") return msg;
      const original = contentToText(msg.content);
      let text = compressToolText(original, compression);
      const toolPos = toolIndexes.indexOf(index);
      const isOlder = toolPos >= 0 && toolPos < toolIndexes.length - keep;
      if (allowOlderTruncation && isOlder && text.length > (settings.olderToolMaxChars ?? 600)) {
        text = `${text.slice(0, settings.olderToolMaxChars ?? 600)}\n[truncated older tool output]`;
      }
      if (compression === "aggressive" && text.length > (settings.singleToolMaxChars ?? 12000)) {
        const id = spillBlob(original, blobDir);
        text = `${text.slice(0, settings.singleToolMaxChars ?? 12000)}\n[truncated; full raw output saved: blob:${id}]`;
      }
      return { ...msg, content: typeof msg.content === "string" || msg.content == null ? text : mapTextContent(msg.content, () => text) };
    });
  }

  if (provider?.explicitCacheControl) {
    if (promptTokenEstimate(body) >= 1024 && Array.isArray(body.messages)) {
      body.messages = attachCacheControl(body.messages);
    }
  } else {
    body.messages = stripCacheControl(body.messages);
    body.tools = stripCacheControl(body.tools);
  }

  const forwardedTokens = promptTokenEstimate(body);
  return { body, rawTokens, forwardedTokens, tokensStripped: Math.max(0, rawTokens - forwardedTokens) };
}

export function detectCapabilities(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let hasImages = false;
  for (const msg of messages) {
    const parts = Array.isArray(msg?.content) ? msg.content : [];
    for (const part of parts) {
      const type = part?.type;
      if (type === "image_url" || type === "image" || type === "input_image" || part?.image_url || part?.image) {
        hasImages = true;
      }
    }
  }
  const hasTools = Array.isArray(body?.tools) && body.tools.length > 0;
  return { hasImages, hasTools };
}
