// What an agent without StingyRoute's hooks is doing, read from the requests it sends through the proxy: the files it
// changed, whether anything was run after that, and whether it is still working. The rules are those of the plugin.
// Held in memory only, and nothing here changes a request. It holds file names and commands, never prompts or replies.
import crypto from "node:crypto";
import { checkedMessage, noteCall } from "./checked.js";
import { shellWrites } from "./explain-first.js";
import { WRITE_NAME, exitCode, readEnvironment } from "./ledger.js";
import { SHELL_TOOLS, extractResponseToolCalls, messageText, parseArgs, pathsOf, recentAssistantCalls, shellCommand } from "./loop-guard.js";

const MAX = 50;
const FILES_MAX = 200;
const MORE_SHELLS = new Set(["execute_bash", "run_shell_command", "run_in_terminal", "run_terminal_command", "run_bash", "local_shell"]);
export const isShell = (name) => SHELL_TOOLS.has(name) || MORE_SHELLS.has(name);
const NOT_FILES = /todo|memory|task|plan/;
const CLIENTS = [["opencode", "OpenCode"], ["cline", "Cline"], ["roo", "Roo Code"], ["kilo", "Kilo Code"], ["goose", "Goose"], ["openhands", "OpenHands"], ["aider", "Aider"], ["openclaw", "OpenClaw"], ["crush", "Crush"], ["qwen", "Qwen Code"], ["codex", "Codex"], ["claude-cli", "Claude"]];
const seen = new Map();

export function resetWatch() {
  seen.clear();
}

export const nameOf = (call) => String(call?.function?.name || call?.name || "").split("__").pop().toLowerCase();

function clientName(headers) {
  const named = String(headers?.["x-stingy-agent"] || "").trim();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(named)) return named;
  const text = `${headers?.["user-agent"] || ""} ${headers?.["x-title"] || ""}`.toLowerCase();
  return CLIENTS.find(([word]) => new RegExp(`(?:^|[^a-z])${word}`).test(text))?.[1] || "";
}

// The files and the last check of one request, from its history alone, so that nothing has to be remembered.
export function readWork(messages, cwd = "") {
  const results = new Map();
  for (const msg of messages) if (msg?.role === "tool") results.set(msg.tool_call_id, msg);
  const files = new Set();
  let entries = [];
  // Without an exit code, a check that shows no failure only counts as run, not as passed.
  let sure = false;
  for (const call of recentAssistantCalls(messages)) {
    const result = results.get(call?.id);
    if (!result) continue;
    const name = nameOf(call);
    const args = parseArgs(call);
    const text = messageText(result.content);
    const code = exitCode(text);
    const about = { session: "s", prompt: "p", now: 1 };
    if (isShell(name)) {
      const command = shellCommand(args);
      const before = entries[0]?.check;
      entries = noteCall(entries, { ...about, tool: "Bash", input: { command }, response: text, failed: result.is_error === true || (code !== null && code !== 0), writes: shellWrites(command, cwd) });
      if (entries[0]?.check !== before) sure = code !== null;
      continue;
    }
    if (result.is_error === true || /^\s*(?:Error\b|<error>|The tool execution failed)/i.test(text)) continue;
    if (!WRITE_NAME.test(name) || NOT_FILES.test(name) || args.command === "view") {
      entries = noteCall(entries, { ...about, tool: String(call?.function?.name || call?.name || ""), input: args, response: text });
      continue;
    }
    const patch = String(args.input ?? args.patch ?? args.patchText ?? "");
    for (const file of [...pathsOf(args), ...[...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1].trim())]) {
      if (files.size < FILES_MAX) files.add(file);
      entries = noteCall(entries, { ...about, tool: "Edit", input: { file_path: file }, response: text });
    }
  }
  const [entry] = entries;
  const code = Boolean(entry && checkedMessage(entries, { session: "s", prompt: "p" }));
  return { files: [...files], unnamed: Boolean(entry?.unnamed), tested: !code ? "" : !entry.check ? "no" : !entry.check.ok ? "failed" : sure || !/tests|build|code check|a run/.test(entry.check.kind) ? "yes" : "ran", check: entry?.check?.kind || "" };
}

// Call it with the request, and again with the answer. An answer without tool calls means that it is finished.
// Returns what is known, or null.
export function watchAgent(identity, { headers, messages, tools, reply, asks = false, now = Date.now() }) {
  // Requests without tools are titles and summaries, and helpers belong to the agent that started them.
  if (!identity?.session || identity.agentId || ["auxiliary", "compaction"].includes(identity.requestClass) || !Array.isArray(messages) || !tools?.length) return null;
  try {
    const old = seen.get(identity.session);
    let next = old;
    if (!reply || !old) {
      // Two chats that begin with the same words look like one session, so the folder is read again each time.
      const env = { cwd: "", branch: "" };
      readEnvironment(env, messages);
      env.cwd ||= old?.root || "";
      const turn = messages.filter((msg) => msg?.role === "user").length;
      const same = old && old.turn === turn && old.root === env.cwd && recentAssistantCalls(messages).length > 0;
      next = { session: identity.session, root: env.cwd, prompt: same ? old.prompt : crypto.randomUUID(), noUndo: same ? old.noUndo : "", agent: clientName(headers) || old?.agent || "", turn, startedAt: old && old.turn === turn && old.state !== "done" ? old.startedAt : now, ...readWork(messages, env.cwd) };
    }
    next = { ...next, at: now, state: asks ? "waiting" : reply && !extractResponseToolCalls(reply).length ? "done" : "working" };
    seen.delete(identity.session);
    seen.set(identity.session, next);
    while (seen.size > MAX) seen.delete(seen.keys().next().value);
    return next;
  } catch {
    // The view must never disturb the agent.
    return null;
  }
}

export const watchedAgents = () => [...seen.values()];
export const watched = (session) => seen.get(session) || null;
