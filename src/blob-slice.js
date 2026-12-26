// Slicing modes for the read_blob MCP tool. Pure functions over the blob text; validation of the
// handle and the file lives in mcp.js. Every reply stays near REPLY_CHARS so it is well under the
// MCP output limits (about 10,000 tokens and 50,000 characters).

export const REPLY_CHARS = 8000;
const DEFAULT_CHAR_LIMIT = 4000;
const DEFAULT_MATCHES = 50;
const MAX_MATCHES = 200;
const SEARCH_LINE_CHARS = 400;
const MAX_QUERY_CHARS = 500;
const HINT_KEYS = 20;

export const BLOB_MODES = ["chars", "lines", "json_path", "search"];

function given(value) {
  return value !== undefined && value !== null && value !== "";
}

function clipped(value, max = 60) {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function intArg(value, name, fallback, min) {
  if (!given(value)) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min) {
    throw new Error(`read_blob ${name} must be an integer of at least ${min}`);
  }
  return number;
}

// Do not end a slice between the two halves of a surrogate pair.
function safeEnd(text, start, end) {
  if (end >= text.length) return text.length;
  const code = text.charCodeAt(end - 1);
  if (code < 0xd800 || code > 0xdbff) return end;
  return end - 1 > start ? end - 1 : end + 1;
}

// A final newline ends the last line; it does not start an empty one.
function splitLines(text) {
  if (!text) return [];
  const parts = text.split("\n");
  if (text.endsWith("\n")) parts.pop();
  let offset = 0;
  return parts.map((part) => {
    const line = { offset, text: part.endsWith("\r") ? part.slice(0, -1) : part };
    offset += part.length + 1;
    return line;
  });
}

function lineRange(args, total) {
  const start = intArg(args.start_line, "start_line", 1, 1);
  const end = intArg(args.end_line, "end_line", total, 1);
  const valid = total ? `valid lines are 1..${total}` : "the blob is empty";
  if (given(args.start_line) && start > total) throw new Error(`read_blob start_line ${start} is out of range; ${valid}`);
  if (given(args.end_line) && end < start) throw new Error(`read_blob end_line ${end} is before start_line ${start}; ${valid}`);
  return { start, end: Math.min(end, total) };
}

function readChars(text, args) {
  const total = text.length;
  const offset = intArg(args.offset, "offset", 0, 0);
  if (offset > 0 && offset >= total) {
    throw new Error(`read_blob offset ${offset} is out of range; ${total ? `valid offsets are 0..${total - 1}` : "the blob is empty"}`);
  }
  const limit = intArg(args.limit, "limit", DEFAULT_CHAR_LIMIT, 1);
  const end = safeEnd(text, offset, Math.min(total, offset + Math.min(limit, REPLY_CHARS)));
  const cut = limit > REPLY_CHARS && end < total ? `; output cut at ${REPLY_CHARS} chars` : "";
  const next = end < total ? `next offset=${end}` : "next: none";
  return { body: text.slice(offset, end), note: `showing ${offset}..${end} of ${total} chars; ${splitLines(text).length} lines total${cut}; ${next}` };
}

function readLines(text, args) {
  const lines = splitLines(text);
  const total = lines.length;
  const { start, end } = lineRange(args, total);
  if (!total) return { body: "", note: "0 lines total; next: none" };
  const endArg = given(args.end_line) ? ` end_line=${end}` : "";
  const out = [];
  let used = 0;
  let last = start - 1;
  let partial = "";
  for (let n = start; n <= end; n += 1) {
    const line = lines[n - 1];
    const row = `${n}: ${line.text}`;
    if (used + row.length + 1 > REPLY_CHARS) {
      if (out.length) break;
      // One line longer than a whole reply (minified output): show its start and continue by characters.
      const shown = safeEnd(line.text, 0, REPLY_CHARS - `${n}: `.length);
      out.push(`${n}: ${line.text.slice(0, shown)}`);
      partial = `; line ${n} cut, read the rest of it with mode=chars offset=${line.offset + shown}`;
      last = n;
      break;
    }
    out.push(row);
    used += row.length + 1;
    last = n;
  }
  const cut = last < end || partial ? `; output cut at ${REPLY_CHARS} chars` : "";
  const next = last < end ? `next start_line=${last + 1}${endArg}` : "next: none";
  return { body: out.join("\n"), note: `lines ${start}..${last} of ${total} total${cut}${partial}; ${next}` };
}

// Keep the match visible when a matching line is too long to show whole.
function matchWindow(line, index) {
  if (line.length <= SEARCH_LINE_CHARS) return line;
  const from = Math.max(0, Math.min(index - SEARCH_LINE_CHARS / 4, line.length - SEARCH_LINE_CHARS));
  const to = safeEnd(line, from, from + SEARCH_LINE_CHARS);
  return `${from > 0 ? "..." : ""}${line.slice(from, to)}${to < line.length ? "..." : ""} [line cut; ${line.length} chars]`;
}

function readSearch(text, args) {
  const query = args.query;
  if (typeof query !== "string" || !query) throw new Error("read_blob search mode needs a non-empty query string");
  if (query.length > MAX_QUERY_CHARS || /[\r\n]/.test(query)) {
    throw new Error(`read_blob query must be a single line of at most ${MAX_QUERY_CHARS} chars`);
  }
  const lines = splitLines(text);
  const total = lines.length;
  const { start, end } = lineRange(args, total);
  const maxMatches = Math.min(MAX_MATCHES, intArg(args.max_matches, "max_matches", DEFAULT_MATCHES, 1));
  // Plain case-insensitive text, never a caller-supplied pattern.
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const out = [];
  let used = 0;
  let matches = 0;
  let next = 0;
  let cut = "";
  for (let n = start; n <= end; n += 1) {
    const line = lines[n - 1].text;
    const hit = pattern.exec(line);
    if (!hit) continue;
    matches += 1;
    if (next) continue;
    const row = `${n}: ${matchWindow(line, hit.index)}`;
    if (out.length >= maxMatches) {
      next = n;
      cut = `; output cut at max_matches=${maxMatches}`;
    } else if (used + row.length + 1 > REPLY_CHARS) {
      next = n;
      cut = `; output cut at ${REPLY_CHARS} chars`;
    } else {
      out.push(row);
      used += row.length + 1;
    }
  }
  const range = total ? `lines ${start}..${end}` : "no lines";
  const endArg = given(args.end_line) ? ` end_line=${end}` : "";
  return {
    body: out.join("\n"),
    note: `${out.length} of ${matches} matching lines shown; searched ${range} of ${total} total${cut}; ${next ? `next start_line=${next}${endArg}` : "next: none"}`,
  };
}

// Dotted keys and [n] indexes only, for example results[0].name or [2].id.
export function parseJsonPath(path) {
  const invalid = () => new Error(`read_blob invalid json_path "${clipped(path)}"; use dotted keys and array indexes only, for example results[0].name or [2].id`);
  if (typeof path !== "string" || !path) throw invalid();
  const token = /\[(0|[1-9]\d*)\]|(\.?)([^.[\]*?()'",\s]+)/y;
  const steps = [];
  while (token.lastIndex < path.length) {
    const first = token.lastIndex === 0;
    const match = token.exec(path);
    if (!match) throw invalid();
    if (match[1] !== undefined) {
      steps.push(Number(match[1]));
      continue;
    }
    // A key needs a dot before it, except at the very start.
    if (first === (match[2] === ".") || match[3] === "$") throw invalid();
    steps.push(match[3]);
  }
  return steps;
}

function describeJson(value) {
  if (Array.isArray(value)) return value.length ? `array of ${value.length}, valid indexes [0]..[${value.length - 1}]` : "empty array";
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (!keys.length) return "empty object";
    const shown = keys.slice(0, HINT_KEYS).map((key) => clipped(key)).join(", ");
    return `object with keys: ${shown}${keys.length > HINT_KEYS ? `, and ${keys.length - HINT_KEYS} more` : ""}`;
  }
  return value === null ? "null" : typeof value;
}

function readJsonPath(text, args) {
  const steps = parseJsonPath(args.json_path);
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("read_blob blob is not valid JSON; use mode=lines or mode=search instead");
  }
  let at = "the root";
  let walked = "";
  for (const step of steps) {
    const found = typeof step === "number"
      ? Array.isArray(value) && step < value.length
      : value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, step);
    if (!found) throw new Error(`read_blob json_path not found: ${at} is ${describeJson(value)}`);
    value = value[step];
    walked += typeof step === "number" ? `[${step}]` : `${walked ? "." : ""}${step}`;
    at = clipped(walked, 120);
  }
  const rendered = JSON.stringify(value, null, 2);
  const page = readChars(rendered, args);
  const offset = intArg(args.offset, "offset", 0, 0);
  const end = offset + page.body.length;
  const kind = describeJson(value);
  const cut = end < rendered.length ? `; output cut; next offset=${end}` : "; next: none";
  const rounded = /[:[,]\s*-?\d{16,}/.test(text) ? "; numbers over 15 digits may be rounded here, use mode=search for exact digits" : "";
  return {
    body: page.body,
    note: `json_path ${clipped(args.json_path, 120)}: ${clipped(kind, 600)}; showing ${offset}..${end} of ${rendered.length} chars of the value; blob has ${splitLines(text).length} lines total${cut}${rounded}`,
  };
}

function inferMode(args) {
  if (given(args.json_path)) return "json_path";
  if (given(args.query)) return "search";
  if (given(args.start_line) || given(args.end_line)) return "lines";
  return "chars";
}

export function sliceBlob(text, args = {}) {
  const mode = given(args.mode) ? args.mode : inferMode(args);
  const readers = { chars: readChars, lines: readLines, json_path: readJsonPath, search: readSearch };
  if (!BLOB_MODES.includes(mode)) throw new Error(`read_blob mode must be one of: ${BLOB_MODES.join(", ")}`);
  const { body, note } = readers[mode](text, args);
  return `${body}\n[${note}]`;
}
