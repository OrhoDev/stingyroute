import { estimateTokensFromBody, estimateTokensFromText } from "./tokens.js";

// Cutting between the two halves of an emoji leaves a lone surrogate, which providers reject as invalid JSON.
export function sliceText(text, max) {
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(max)) ? max - 1 : max;
  return text.slice(0, end);
}

// Cuts the middle out of command output. Test failures and build errors usually come last, so the end gets most of the room.
export function cutMiddle(text, max, marker) {
  const head = sliceText(text, Math.floor(max / 3));
  let start = text.length - (max - head.length);
  if (/[\uDC00-\uDFFF]/.test(text.charAt(start)) && /[\uD800-\uDBFF]/.test(text.charAt(start - 1))) start += 1;
  return `${head}\n${marker}\n${text.slice(start)}`;
}

const METADATA_KEYS = new Set(["$schema", "$comment", "$id", "title", "examples"]);
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_VALUE_KEYS = new Set(["default", "const", "enum", "examples"]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TRACKING_PARAM = /^(utm_[^=]*|fbclid|gclid|mc_cid|mc_eid|ref_src|igshid|yclid|msclkid)$/i;
const KEEP_ATTR = new Set(["href", "src", "alt", "title", "id", "name", "role", "aria-label", "type", "value", "placeholder", "disabled", "data-error", "data-status"]);
const DROP_ATTR = /^(class|style|data-[\w-]+|aria-hidden|tabindex|draggable|crossorigin|integrity)$/i;
const CORE_TOOL = /^(tool_search|help|list_.*|.*_search)$/i;

export function toolNameOf(tool) {
  return String(tool?.function?.name || tool?.name || "");
}

export function globMatch(name, pattern) {
  const text = String(name || "").toLowerCase();
  const glob = String(pattern || "").toLowerCase();
  let ti = 0;
  let pi = 0;
  let star = -1;
  let mark = 0;
  while (ti < text.length) {
    if (pi < glob.length && (glob[pi] === "?" || glob[pi] === text[ti])) {
      ti += 1;
      pi += 1;
    } else if (pi < glob.length && glob[pi] === "*") {
      star = pi;
      mark = ti;
      pi += 1;
    } else if (star !== -1) {
      pi = star + 1;
      mark += 1;
      ti = mark;
    } else {
      return false;
    }
  }
  while (pi < glob.length && glob[pi] === "*") pi += 1;
  return pi === glob.length;
}

function matchesAny(name, patterns) {
  return (patterns || []).some((pattern) => globMatch(name, pattern));
}

export function referencedToolNames(messages) {
  const names = new Set();
  for (const msg of messages || []) {
    for (const call of msg?.tool_calls || []) {
      const name = call?.function?.name || call?.name;
      if (name) names.add(String(name));
    }
  }
  return names;
}

export function filterToolsForProfile(tools, profile, messages) {
  if (!Array.isArray(tools)) return { tools, pruned: 0, prunedTokens: 0 };
  const include = Array.isArray(profile?.includeTools) ? profile.includeTools : [];
  const exclude = Array.isArray(profile?.excludeTools) ? profile.excludeTools : [];
  if (!include.length && !exclude.length) return { tools, pruned: 0, prunedTokens: 0 };
  const referenced = referencedToolNames(messages);
  const kept = [];
  let prunedTokens = 0;
  for (const tool of tools) {
    const name = toolNameOf(tool);
    const allowed = referenced.has(name) || ((!include.length || matchesAny(name, include)) && !matchesAny(name, exclude));
    if (allowed) kept.push(tool);
    else prunedTokens += estimateTokensFromText(JSON.stringify(tool));
  }
  return { tools: kept, pruned: tools.length - kept.length, prunedTokens };
}

function intentText(messages) {
  const recent = (messages || []).filter((msg) => msg?.role === "user" || msg?.role === "assistant").slice(-2);
  return recent.map((msg) => (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || ""))).join("\n").toLowerCase();
}

export function pruneToolsDynamically(tools, profile, provider, messages) {
  if (!Array.isArray(tools) || tools.length <= 8) return { tools, pruned: 0, prunedTokens: 0 };
  if (profile?.dynamicToolPruning !== "free-only" || provider?.isFree !== true) return { tools, pruned: 0, prunedTokens: 0 };
  const referenced = referencedToolNames(messages);
  const intent = intentText(messages);
  const kept = [];
  let prunedTokens = 0;
  for (const tool of tools) {
    const name = toolNameOf(tool);
    const desc = String(tool?.function?.description || tool?.description || "").toLowerCase();
    const tokens = name.toLowerCase().split(/[_\.\-]+/).filter((part) => part.length >= 4 && part !== "tool");
    const relevant = referenced.has(name) || CORE_TOOL.test(name) || intent.includes(name.toLowerCase()) || tokens.some((part) => intent.includes(part)) || (desc && intent.split(/\W+/).some((word) => word.length >= 4 && desc.includes(word)));
    if (relevant) kept.push(tool);
    else prunedTokens += estimateTokensFromText(JSON.stringify(tool));
  }
  if (!kept.length) return { tools, pruned: 0, prunedTokens: 0 };
  return { tools: kept, pruned: tools.length - kept.length, prunedTokens };
}

function trimDescription(text, max) {
  const value = String(text || "");
  if (!max || value.length <= max) return value;
  const sliced = sliceText(value, max);
  const cut = sliced.replace(/\s+\S*$/, "");
  return `${(cut || sliced).trim()}…`;
}

function dropEnumBoilerplate(description, enumValues) {
  if (!description || !Array.isArray(enumValues) || !enumValues.length) return description;
  const listed = enumValues.map((item) => String(item)).join(", ");
  const suffix = new RegExp(`(?:\\s*(?:one of|values?)\\s*:?\\s*)${listed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.?$`, "i");
  return String(description).replace(suffix, "").trim();
}

function looksLikeSchema(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return false;
  return ["type", "properties", "items", "$ref", "$schema", "anyOf", "oneOf", "allOf", "enum", "additionalProperties", "prefixItems"].some((key) => Object.prototype.hasOwnProperty.call(node, key));
}

function assignOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function compactSchemaMap(value, options) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out = {};
  for (const [name, schema] of Object.entries(value)) assignOwn(out, name, compactSchemaNode(schema, options));
  return out;
}

export function compactSchemaNode(node, options = {}) {
  if (Array.isArray(node)) return node.map((item) => compactSchemaNode(item, options));
  if (!node || typeof node !== "object") return node;
  const schema = looksLikeSchema(node);
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (schema && METADATA_KEYS.has(key)) continue;
    if (SCHEMA_VALUE_KEYS.has(key)) {
      assignOwn(out, key, value);
      continue;
    }
    if (SCHEMA_MAP_KEYS.has(key)) {
      assignOwn(out, key, compactSchemaMap(value, options));
      continue;
    }
    if (key === "description" && typeof value === "string" && schema) {
      let next = dropEnumBoilerplate(value, node.enum);
      if (options.schemaMaxDescChars) next = trimDescription(next, options.schemaMaxDescChars);
      assignOwn(out, "description", next);
      continue;
    }
    assignOwn(out, key, compactSchemaNode(value, options));
  }
  if (schema && out.strict === true && out.additionalProperties !== false) assignOwn(out, "additionalProperties", false);
  return out;
}

export function schemaDietLimit(profile, settings) {
  if (settings?.schemaMaxDescChars === null) return null;
  if (Number.isFinite(Number(settings?.schemaMaxDescChars))) return Number(settings.schemaMaxDescChars);
  return (profile?.compression || "aggressive") === "aggressive" ? 160 : null;
}

export function applySchemaDiet(tools, profile, settings) {
  if (!Array.isArray(tools)) return { tools, saved: 0 };
  const compression = profile?.compression || "aggressive";
  const limit = schemaDietLimit(profile, settings);
  if (compression !== "aggressive" && limit == null) return { tools, saved: 0 };
  const before = estimateTokensFromText(JSON.stringify(tools));
  const next = tools.map((tool) => {
    const copy = tool && typeof tool === "object" ? { ...tool } : tool;
    if (copy?.function && typeof copy.function === "object") {
      copy.function = { ...copy.function };
      if (copy.function.parameters) copy.function.parameters = compactSchemaNode(copy.function.parameters, { schemaMaxDescChars: limit });
    }
    if (copy?.parameters) copy.parameters = compactSchemaNode(copy.parameters, { schemaMaxDescChars: limit });
    if (copy?.strict === true || copy?.function?.strict === true) {
      const schema = copy.function?.parameters || copy.parameters;
      if (schema && typeof schema === "object" && schema.additionalProperties !== false) schema.additionalProperties = false;
    }
    return copy;
  });
  const after = estimateTokensFromText(JSON.stringify(next));
  return { tools: next, saved: Math.max(0, before - after) };
}

function stripTrackingParams(url) {
  try {
    const parsed = new URL(url);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (!TRACKING_PARAM.test(key)) continue;
      parsed.searchParams.delete(key);
      changed = true;
    }
    return changed ? parsed.toString() : url;
  } catch {
    return url;
  }
}

export function stripTrackingUrls(text) {
  return String(text).replace(/https?:\/\/[^\s"'<>]+/gi, (url) => stripTrackingParams(url));
}

function cleanOpeningTag(tag) {
  return tag.replace(/\s+([^\s=/>]+)(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?/g, (full, name) => {
    const attr = String(name || "").toLowerCase();
    if (KEEP_ATTR.has(attr)) return full;
    if (DROP_ATTR.test(attr)) return "";
    return full;
  });
}

export function stripHtmlAttributeNoise(text) {
  // Stopping at the next "<" keeps unclosed tags from rescanning the rest of the text.
  return String(text).replace(/<[a-zA-Z][^<>]*>/g, (tag) => cleanOpeningTag(tag));
}

export function looksLikeBotChallenge(text) {
  const value = String(text || "");
  const fingerprint = /Just a moment\.\.\./i.test(value) && (/cf-browser-verification/i.test(value) || /Enable JavaScript and cookies to continue/i.test(value) || /Checking your browser/i.test(value));
  if (!fingerprint) return false;
  const body = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/Just a moment\.\.\.|Enable JavaScript and cookies to continue|Checking your browser|cf-browser-verification/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return body.length < 400;
}

export function deepCleanDom(text) {
  let next = stripTrackingUrls(text);
  next = stripHtmlAttributeNoise(next);
  return next;
}

function isPrimitive(value) {
  return value == null || ["string", "number", "boolean"].includes(typeof value);
}

function isShortFlat(value) {
  if (isPrimitive(value)) return true;
  if (Array.isArray(value)) return value.length <= 4 && value.every(isPrimitive);
  if (value && typeof value === "object") {
    const entries = Object.values(value);
    return entries.length <= 4 && entries.every(isPrimitive);
  }
  return false;
}

function uniformRows(items) {
  if (!Array.isArray(items) || items.length < 5) return null;
  if (!items.every((item) => item && typeof item === "object" && !Array.isArray(item))) return null;
  const keys = Object.keys(items[0]).sort();
  if (!keys.length) return null;
  for (const item of items) {
    const itemKeys = Object.keys(item).sort();
    if (itemKeys.length !== keys.length || itemKeys.some((key, index) => key !== keys[index])) return null;
    if (!keys.every((key) => isShortFlat(item[key]))) return null;
  }
  return { keys, rows: items.map((item) => keys.map((key) => item[key])) };
}

const UNSAFE_JSON_INTEGER = /(?:^|[^0-9.])-?\d{16,}(?:[^0-9.]|$)/;

export function jsonRawHasUnsafeInteger(text) {
  return UNSAFE_JSON_INTEGER.test(String(text || ""));
}

export function jsonUnsafeToRewrite(text, value) {
  if (jsonRawHasUnsafeInteger(text)) return true;
  const stack = [value];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const key of Object.keys(current)) {
      if (DANGEROUS_KEYS.has(key)) return true;
      stack.push(current[key]);
    }
  }
  return false;
}

function packValue(value) {
  if (Array.isArray(value)) {
    const table = uniformRows(value);
    if (!table) return value.map(packValue);
    const packed = { _table: table.keys, _rows: table.rows };
    const plain = JSON.stringify(value);
    const next = JSON.stringify(packed);
    return next.length <= plain.length * 0.75 ? packed : value;
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) assignOwn(out, key, packValue(item));
    return out;
  }
  return value;
}

export function packJsonTables(text) {
  const trimmed = String(text || "").trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return { text, saved: 0 };
  try {
    if (jsonRawHasUnsafeInteger(trimmed)) return { text, saved: 0 };
    const parsed = JSON.parse(trimmed);
    if (jsonUnsafeToRewrite(trimmed, parsed)) return { text, saved: 0 };
    const packed = packValue(parsed);
    const next = JSON.stringify(packed);
    if (next === JSON.stringify(parsed)) return { text, saved: 0 };
    if (next.length <= JSON.stringify(parsed).length * 0.75 || next.length < trimmed.length) {
      return { text: next, saved: Math.max(0, estimateTokensFromText(trimmed) - estimateTokensFromText(next)) };
    }
    return { text, saved: 0 };
  } catch {
    return { text, saved: 0 };
  }
}

function normalizeParagraph(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

export function dedupeSystemText(text) {
  const source = String(text || "");
  const parts = source.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~|<!--\s*immutable\s*-->[\s\S]*?<!--\s*\/immutable\s*-->)/i);
  const seen = new Set();
  let saved = 0;
  const next = parts.map((part, index) => {
    if (index % 2 === 1) return part;
    let chunk = part.replace(/\n{3,}/g, "\n\n").replace(/^[=\-]{11,}$/gm, "---");
    const paragraphs = chunk.split(/\n{2,}/);
    const kept = [];
    for (const paragraph of paragraphs) {
      const norm = normalizeParagraph(paragraph);
      if (norm.length >= 80 && seen.has(norm)) {
        saved += estimateTokensFromText(paragraph);
        continue;
      }
      if (norm.length >= 80) seen.add(norm);
      kept.push(paragraph);
    }
    return kept.join("\n\n");
  });
  return { text: next.join(""), saved };
}

export function trimOlderNarration(messages, provider, settings) {
  const mode = settings?.memorySweep || "free-only";
  const tokens = estimateTokensFromBody(messages || []);
  const milestone = mode === "milestone" && tokens >= (settings?.compactAtTokens ?? 80000);
  if (!(provider?.isFree === true || milestone)) return { messages, saved: 0 };
  const keep = settings?.keepRecentToolMessages ?? 2;
  const callIndexes = [];
  (messages || []).forEach((msg, index) => {
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) callIndexes.push(index);
  });
  const keepCount = Math.max(0, Number(keep) || 0);
  const recent = new Set(keepCount > 0 ? callIndexes.slice(-keepCount) : []);
  let saved = 0;
  const next = (messages || []).map((msg, index) => {
    if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) return msg;
    if (recent.has(index)) return msg;
    if (typeof msg.content !== "string" || msg.content.length <= 220) return msg;
    const sentence = msg.content.split(/(?<=[.!?])\s+/)[0] || msg.content;
    const trimmed = `${sentence.slice(0, 140)}${sentence.length > 140 || msg.content.length > sentence.length ? "…" : ""}`;
    saved += Math.max(0, estimateTokensFromText(msg.content) - estimateTokensFromText(trimmed));
    return { ...msg, content: trimmed };
  });
  return { messages: next, saved };
}

function toolPrefix(name) {
  const parts = String(name || "").split(/__|[_.\-]/).filter(Boolean);
  if (parts.length >= 3 && parts[0] === "mcp") return `${parts[0]}_${parts[1]}_*`;
  if (parts.length >= 2) return `${parts[0]}_*`;
  return `${name || "tool"}*`;
}

// "mcp__github__create_issue" belongs to the "mcp__github" server.
export function toolServer(name) {
  const mcp = /^mcp__(.+?)__/.exec(String(name || ""));
  return mcp ? `mcp__${mcp[1]}` : "builtin";
}

const SECTION_LABELS = { memory: "CLAUDE.md / AGENTS.md", catalog: "skills / plugins / agents catalog", base: "base system prompt", context: "other injected context" };
const SECTION_MARKERS = [
  ["memory", /^(#+ *claudeMd\b|Contents of .*(CLAUDE|AGENTS)(\.local)?\.md|# *AGENTS\.md instructions)/i],
  ["catalog", /^(#+ *(available )?(skills|plugins|agents)\b|The following (skills|plugins|agent types|deferred tools)\b|Available (skills|agent types)\b|<skills_instructions>|<plugins_instructions>)/i],
];

function partsText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n");
}

// Splits one block of text at the marker lines. A new top-level heading ends a catalog.
function addSections(totals, text, fallback) {
  let kind = fallback;
  let lines = [];
  const flush = () => {
    const chunk = lines.join("\n").trim();
    if (chunk) totals[kind] = (totals[kind] || 0) + estimateTokensFromText(chunk);
    lines = [];
  };
  for (const line of text.split("\n")) {
    let next = SECTION_MARKERS.find(([, marker]) => marker.test(line))?.[0];
    if (!next && kind === "catalog" && /^# /.test(line)) next = fallback;
    if (next && next !== kind) {
      flush();
      kind = next;
    }
    lines.push(line);
  }
  flush();
}

// Text the client injects into the opening user turns, such as CLAUDE.md and the skills list.
function injectedContext(messages) {
  const blocks = [];
  for (const msg of messages) {
    if (msg?.role === "assistant") break;
    if (msg?.role !== "user") continue;
    const text = partsText(msg.content);
    for (const match of text.matchAll(/<system-reminder>([\s\S]*?)<\/system-reminder>/g)) blocks.push(match[1]);
    if (/^\s*# *AGENTS\.md instructions/i.test(text)) blocks.push(text);
  }
  return blocks;
}

export function buildPrefixAnatomy(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const systemText = messages.filter((msg) => msg?.role === "system" || msg?.role === "developer").map((msg) => (typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || ""))).join("\n");
  const other = messages.filter((msg) => msg?.role !== "system" && msg?.role !== "developer");
  const systemTokens = estimateTokensFromText(systemText);
  const toolsTokens = estimateTokensFromText(JSON.stringify(tools));
  const messagesTokens = estimateTokensFromBody(other);
  const groups = new Map();
  const servers = new Map();
  const toolRows = tools.map((tool) => {
    const name = toolNameOf(tool);
    const tokens = estimateTokensFromText(JSON.stringify(tool));
    const prefix = toolPrefix(name);
    const group = groups.get(prefix) || { prefix, count: 0, tokens: 0 };
    group.count += 1;
    group.tokens += tokens;
    groups.set(prefix, group);
    const server = servers.get(toolServer(name)) || { server: toolServer(name), count: 0, tokens: 0 };
    server.count += 1;
    server.tokens += tokens;
    servers.set(server.server, server);
    return { name, tokens };
  });
  const sections = [];
  const lines = systemText.split(/\n/);
  let current = { buf: [] };
  let index = 0;
  const flush = () => {
    if (!current.buf.length) return;
    index += 1;
    sections.push({ index, label: `section #${index}`, tokenCount: estimateTokensFromText(current.buf.join("\n")) });
  };
  for (const line of lines) {
    if (/^#{1,6}\s+\S/.test(line)) {
      flush();
      current = { buf: [line] };
    } else current.buf.push(line);
  }
  flush();
  const sectionTotals = {};
  for (const msg of messages) {
    if (msg?.role === "system" || msg?.role === "developer") addSections(sectionTotals, partsText(msg.content), "base");
  }
  let contextTokens = 0;
  for (const block of injectedContext(messages)) {
    contextTokens += estimateTokensFromText(block);
    addSections(sectionTotals, block, "context");
  }
  return {
    contextTokens,
    turn0Tokens: systemTokens + toolsTokens + contextTokens,
    servers: [...servers.values()].sort((a, b) => b.tokens - a.tokens),
    sectionGroups: Object.entries(sectionTotals).map(([kind, tokens]) => ({ kind, label: SECTION_LABELS[kind], tokens })).sort((a, b) => b.tokens - a.tokens),
    systemTokens,
    toolsTokens,
    messagesTokens,
    toolsCount: tools.length,
    totalPrefixTokens: systemTokens + toolsTokens,
    groups: [...groups.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 10),
    topTools: toolRows.sort((a, b) => b.tokens - a.tokens).slice(0, 10),
    systemSections: sections.sort((a, b) => b.tokenCount - a.tokenCount).slice(0, 8),
  };
}

export function missingFilteredTool(originalTools, sentTools, names) {
  const original = new Set((originalTools || []).map(toolNameOf));
  const sent = new Set((sentTools || []).map(toolNameOf));
  return (names || []).some((name) => original.has(name) && !sent.has(name));
}
