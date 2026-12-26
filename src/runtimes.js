// Which agent runtime sent a request, and which session and lane it belongs to (docs/AGENT_RUNTIMES_RESEARCH.md).
// Claude Code and Codex are never claimed here: their own handling stays exactly as it was.

const header = (headers, name) => String(headers?.[name] || "").trim().slice(0, 256);

function isClaudeCode(headers) {
  return /claude-(cli|code)/i.test(header(headers, "user-agent")) || Object.keys(headers).some((name) => name.startsWith("x-claude-code-"));
}

function isCodex(headers) {
  return /codex/i.test(`${header(headers, "user-agent")} ${header(headers, "originator")}`)
    || Boolean(headers["x-openai-subagent"]) || Object.keys(headers).some((name) => name.startsWith("x-codex-"));
}

const CLIENT_NAMES = new Set(["opencode", "gemini-cli", "cline", "openclaw", "openhands", "goose", "pi", "aider", "browser-use", "freefall"]);

// The client by its own User-Agent, or by `x-stingyroute-client`, which the setup snippets add for clients whose
// User-Agent says nothing.
function clientName(headers) {
  const agent = header(headers, "user-agent");
  if (/^GeminiCLI/i.test(agent)) return "gemini-cli";
  if (/\bCline\//i.test(agent)) return "cline";
  const named = header(headers, "x-stingyroute-client").toLowerCase();
  if (CLIENT_NAMES.has(named)) return named;
  if (/openclaw/i.test(agent)) return "openclaw";
  if (/openhands/i.test(agent)) return "openhands";
  if (/opencode/i.test(agent)) return "opencode";
  if (/^freefall\//i.test(agent)) return "freefall";
  if (/\bbrowser-use\//i.test(agent)) return "browser-use";
  return "";
}

const identity = (client, session = "", parent = "", affinity = session) => ({ client, session, parent, affinity });

/**
 * { client, session, parent, affinity } for a known runtime, or null. `session` is the lane's own id ("" when the
 * runtime sends none), `parent` is set on child lanes, `affinity` is the id that groups requests for cache routing.
 */
export function runtimeIdentity(headers = {}) {
  // OpenCode V2 and Goose name their sessions in headers nothing else sends.
  const openCode = header(headers, "x-opencode-session-id");
  if (openCode && !isClaudeCode(headers)) {
    const affinity = header(headers, "x-session-affinity") || header(headers, "x-session-id") || header(headers, "x-opencode-session") || openCode;
    return identity("opencode", openCode, header(headers, "x-opencode-parent-session-id") || header(headers, "x-parent-session-id"), affinity);
  }
  if (isClaudeCode(headers) || isCodex(headers)) return null;
  const goose = header(headers, "agent-session-id");
  if (goose) return identity("goose", goose);
  const client = clientName(headers);
  // Cline and OpenClaw also send x-opencode-session, to OpenCode's own hosts.
  const generic = header(headers, "x-opencode-session");
  if (client === "cline") return identity(client, header(headers, "x-task-id") || generic);
  // Pi: session-id with x-client-request-id, or x-session-id on the OpenRouter format.
  const paired = header(headers, "session-id");
  if (paired && header(headers, "x-client-request-id")) return identity(client || "pi", paired);
  const single = header(headers, "x-session-id");
  if (single) return identity(client || "pi", single);
  if (generic) return identity(client || "opencode", generic);
  return client ? identity(client) : null;
}

export const CLIENT_LABELS = { opencode: "OpenCode", goose: "Goose", pi: "Pi", cline: "Cline", openclaw: "OpenClaw", openhands: "OpenHands", "gemini-cli": "Gemini CLI", aider: "Aider", "browser-use": "browser-use", freefall: "Freefall" };

// Child sessions roll up to the root session, so a session cap covers its subagents, however deep they nest.
export const ROOT_MAX = 1000;
const roots = new Map();
const mapped = new Map();

let store = null;
let loaded = false;

export function setRuntimeStore(next) {
  store = next;
  loaded = false;
}

export function resetRuntimes() {
  roots.clear();
  mapped.clear();
  loaded = false;
}

const pairs = (value) => (Array.isArray(value) ? value.filter((pair) => Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string").slice(-ROOT_MAX) : []);
const dump = () => ({ roots: [...roots], mapped: [...mapped] });

function ready() {
  if (loaded || !store) return;
  loaded = true;
  const kept = store.load();
  for (const [key, value] of pairs(kept?.roots)) roots.set(key, value);
  for (const [key, value] of pairs(kept?.mapped)) mapped.set(key, value);
}

function remember(map, key, value) {
  const changed = map.get(key) !== value;
  map.delete(key);
  map.set(key, value);
  while (map.size > ROOT_MAX) map.delete(map.keys().next().value);
  if (changed) store?.save(dump);
  return value;
}

/** { client, session, agent } for guard lanes and dashboard rows, or null when the runtime names no session. */
export function runtimeLane(headers = {}) {
  const found = runtimeIdentity(headers);
  if (!found?.session) return null;
  if (!found.parent) return { client: found.client, session: found.session, agent: "main", parent: "" };
  ready();
  const root = remember(roots, found.session, roots.get(found.parent) || found.parent);
  return { client: found.client, session: root, agent: found.session, parent: found.parent };
}

// The same for requests that name their session only with x-stingyroute-* headers.
export function stingyrouteLane(headers = {}) {
  const session = header(headers, "x-stingyroute-session");
  return session ? { client: "stingyroute", session, agent: header(headers, "x-stingyroute-agent") || "main", parent: "" } : null;
}

/**
 * The value to send OpenRouter as `session_id` for a runtime's session, or "". It is decided on the lane's first turn:
 * a lane first seen with replies already in its history is left alone.
 */
export function runtimeSessionId(headers = {}, body = {}) {
  const found = runtimeIdentity(headers);
  if (!found?.affinity) return "";
  const key = `${found.client}|${found.session}`;
  ready();
  let value = mapped.get(key);
  if (value === undefined) {
    const history = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : [];
    const replied = history.some((item) => item?.role === "assistant" || item?.role === "model" || item?.type === "function_call");
    value = replied ? "" : found.affinity;
  }
  return remember(mapped, key, value);
}
