// "What are my agents doing": one plain card for each session, from what the hooks saw. It holds the project folder,
// file names and states. It never holds prompts, replies or commands.
import path from "node:path";
import { covers, fullPath, isUsers, patchFiles } from "./explain-first.js";

const KEEP_MAX = 60;
const KEEP_MS = 12 * 60 * 60 * 1000;
// A working session reports every tool call, but saving that every few seconds is enough.
const SAVE_EVERY_MS = 10000;
// Without a sign for this long, it may be thinking, or its window was closed. The card says only what is known.
const QUIET_MS = 5 * 60 * 1000;
const GONE_MS = 2 * 60 * 60 * 1000;
const SHOW_DONE_MS = 60 * 60 * 1000;
const FOLLOW_UP_MS = 30 * 60 * 1000;
const FILES_MAX = 200;

const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);
const ASKING = new Map([["AskUserQuestion", "It has a question for you"], ["ExitPlanMode", "It wants you to look at a plan"]]);
export const NEEDS_OK = "It needs your OK to go on";

// The project files that a finished call changed.
export function changedBy({ tool, input, response, cwd }) {
  const command = Array.isArray(input?.command) ? input.command.join("\n") : input?.command;
  const own = tool === "apply_patch" ? patchFiles(String(command || "")) : /^(?:Edit|MultiEdit|Write|NotebookEdit)$/.test(tool) ? [input?.file_path || input?.notebook_path] : [];
  const diff = response?.bashEditDiff;
  const others = diff && !diff.shared ? ["changedFiles", "createdFiles", "deletedFiles"].flatMap((name) => list(diff[name])) : [];
  return [...new Set([...list(own), ...others].filter((file) => isUsers(file, cwd)).map((file) => path.resolve(cwd || ".", file).replace(/\\/g, "/")))];
}

// What one hook call says about a session, or null when it says nothing new.
// `agreed` is what the user agreed to: { title, files, prompt }.
export function noteNow(entries, { session, prompt, target, root, event, tool = "", type = "", asks = false, files = [], background = false, agreed = null, now }) {
  if (!session) return null;
  const old = entries.find((entry) => entry.session === session);
  if (event === "session-end") return old ? entries.filter((entry) => entry !== old) : null;
  const fresh = { session, target, root, prompt, state: "", why: "", startedAt: now, at: now, files: [], extra: [] };
  // Events about the session itself, such as a notification, may come without the request.
  const next = !old || (prompt && old.prompt && prompt !== old.prompt) || event === "prompt" ? { ...fresh, root: old?.root || root } : { ...old, prompt: old.prompt || prompt };
  if (event === "prompt" || event === "post-tool" || event === "tool-failed") [next.state, next.why] = ["working", ""];
  else if (event === "pre-tool") [next.state, next.why] = asks ? ["waiting", NEEDS_OK] : ASKING.has(tool) ? ["waiting", ASKING.get(tool)] : ["working", ""];
  // Codex says so right when it asks for permission.
  else if (event === "asking") [next.state, next.why] = ["waiting", NEEDS_OK];
  else if (event === "stop") [next.state, next.why] = background ? ["working", "In the background"] : ["done", ""];
  else if (event === "notification") {
    if (/^(?:permission_prompt|elicitation_dialog|elicitation_url_dialog)$/.test(type)) [next.state, next.why] = ["waiting", old?.state === "waiting" && old.why ? old.why : NEEDS_OK];
    // Claude waits for the next request, also after the user stopped it.
    else if (type === "idle_prompt" && old && old.state !== "done") [next.state, next.why] = ["done", ""];
    else return null;
  } else return null;
  if (files.length) {
    next.files = [...new Set([...next.files, ...files])].slice(0, FILES_MAX);
    if (agreed?.title && (agreed.prompt === null || agreed.prompt === prompt)) next.extra = [...new Set([...next.extra, ...files.filter((file) => !covers(list(agreed.files), fullPath(file, ".")))])].slice(0, FILES_MAX);
  }
  const same = old && next.state === old.state && next.why === old.why && next.prompt === old.prompt && next.files.length === old.files.length && next.extra.length === old.extra.length;
  if (same && event !== "prompt" && now - old.at < SAVE_EVERY_MS) return null;
  return [...entries.filter((entry) => entry !== old && now - entry.at <= KEEP_MS), { ...next, at: now }].slice(-KEEP_MAX);
}

const AGENTS = { claude: "Claude", codex: "Codex", "gemini-cli": "Gemini", cursor: "Cursor", copilot: "Copilot", antigravity: "Antigravity", conversation: "Another agent" };
export const agentName = (id) => AGENTS[id] || String(id || "Another agent");
const ORDER = ["waiting", "working", "quiet", "done"];
const rel = (root, file) => {
  const base = fullPath(root || ".", ".").replace(/\/$/, "");
  return fullPath(file, ".").startsWith(`${base}/`) ? file.slice(base.length + 1) : file;
};

// The cards to show, the ones that need the user first. `fleet` is what the proxy saw, if it runs.
export function nowCards({ entries = [], explained = [], checked = [], copied = () => false, fleet = [], watched = [], now }) {
  const cards = [];
  const known = new Set();
  for (const entry of entries) {
    if (!entry?.session) continue;
    const quietFor = now - entry.at;
    known.add(entry.session);
    if (quietFor > (entry.state === "done" ? SHOW_DONE_MS : GONE_MS)) continue;
    const agreed = explained.find((item) => item.session === entry.session && item.title);
    // An agreement gets its request with the next tool call. Until then the time tells which one it belongs to.
    const own = agreed && (agreed.prompt === null ? agreed.at >= entry.startedAt : agreed.prompt === entry.prompt);
    const check = checked.find((item) => item.session === entry.session && item.prompt === entry.prompt);
    const turns = fleet.filter((row) => row.session === entry.session);
    const spent = turns.reduce((sum, row) => sum + (Number(row.costUsd) || 0), 0);
    cards.push({
      id: entry.session.slice(0, 8),
      project: path.basename(entry.root || "") || "Unknown folder",
      agent: agentName(entry.target),
      state: entry.state === "working" && quietFor > QUIET_MS ? "quiet" : entry.state,
      why: entry.why,
      sinceMs: Math.max(0, entry.state === "working" && quietFor <= QUIET_MS ? now - entry.startedAt : quietFor),
      agreed: own ? agreed.title : "",
      earlier: !own && agreed && now - agreed.at <= FOLLOW_UP_MS ? agreed.title : "",
      files: list(entry.files).map((file) => rel(entry.root, file)),
      extra: list(entry.extra).map((file) => rel(entry.root, file)),
      // Only Claude Code reports how a command ended.
      tested: entry.target !== "claude" || !check || (!check.files.length && !check.unnamed) ? "" : !check.check ? "no" : check.check.ok ? "yes" : "failed",
      check: check?.check?.kind || "",
      changed: Boolean(entry.files?.length || check?.unnamed),
      spentUsd: spent,
      undo: copied(entry),
    });
  }
  // Agents without hooks, as far as their requests show it.
  for (const entry of watched) {
    if (known.has(entry.session)) continue;
    known.add(entry.session);
    const quietFor = now - entry.at;
    if (quietFor > (entry.state === "done" ? SHOW_DONE_MS : GONE_MS)) continue;
    const turns = fleet.filter((row) => row.session === entry.session);
    const quiet = entry.state === "working" && quietFor > QUIET_MS;
    cards.push({
      id: entry.session.slice(0, 8), project: path.basename(entry.root.replace(/\\/g, "/")), agent: entry.agent || agentName(turns[0]?.client),
      state: quiet ? "quiet" : entry.state, why: entry.state === "waiting" ? NEEDS_OK : "", sinceMs: Math.max(0, entry.state === "working" && !quiet ? now - entry.startedAt : quietFor),
      agreed: "", earlier: "", files: list(entry.files).map((file) => rel(entry.root, file)), extra: [], tested: entry.tested, check: entry.check,
      changed: Boolean(entry.files.length || entry.unnamed), spentUsd: turns.reduce((sum, row) => sum + (Number(row.costUsd) || 0), 0), undo: copied(entry), undoBy: "command", noUndo: entry.noUndo || "",
    });
  }
  // The rest is known only by the number of requests.
  const others = new Map();
  for (const row of fleet) {
    if (!row.active || known.has(row.session)) continue;
    const seen = Date.parse(row.lastSeen) || 0;
    const own = others.get(row.session) || { row, seen: 0, spent: 0, requests: 0 };
    others.set(row.session, { row, seen: Math.max(own.seen, seen), spent: own.spent + (Number(row.costUsd) || 0), requests: own.requests + (Number(row.requests) || 0) });
  }
  for (const [session, { row, seen, spent, requests }] of others) {
    cards.push({ id: session.slice(0, 8), project: "", agent: agentName(row.client), state: "seen", why: "", sinceMs: Math.max(0, now - seen), requests, agreed: "", earlier: "", files: [], extra: [], tested: "", check: "", changed: false, spentUsd: spent, undo: false });
  }
  const rank = (card) => (card.state === "seen" ? 1.5 : ORDER.indexOf(card.state));
  return cards.sort((a, b) => rank(a) - rank(b) || a.sinceMs - b.sinceMs);
}

const one = (text) => String(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ");
const span = (ms) => {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"}`;
};
const some = (files) => `${files.slice(0, 3).map(one).join(", ")}${files.length > 3 ? `, and ${files.length - 3} more` : ""}`;

// The words of a card, the same in the terminal and on the dashboard: { title, status, tone, lines: [[label, text]] }.
export function cardText(card) {
  const time = span(card.sinceMs);
  const status = {
    waiting: `NEEDS YOU: ${card.why || NEEDS_OK} (for ${time})`,
    working: `${card.why || "Working"} (${time})`,
    quiet: `No sign for ${time}. It may be thinking, or its window was closed.`,
    done: `Finished ${time} ago`,
    seen: `Last request ${time} ago`,
  }[card.state] || "";
  const lines = [];
  if (card.agreed) lines.push(["You agreed to", one(card.agreed)]);
  else if (card.earlier) lines.push(["You agreed earlier to", one(card.earlier)]);
  if (card.files.length) lines.push(["Changed", `${card.files.length} file${card.files.length === 1 ? "" : "s"}: ${some(card.files)}`]);
  else if (card.changed) lines.push(["Changed", "files, by a command that did not say which"]);
  if (card.extra.length) lines.push(["Not in the plan", some(card.extra)]);
  if (card.tested) lines.push(["Tested", { no: "not since the last change", yes: `yes, ${card.check} passed after the last change`, ran: `${card.check} ran after the last change, and showed no failure`, failed: `the last check FAILED (${card.check})` }[card.tested]]);
  if (card.requests) lines.push(["Requests", String(card.requests)]);
  if (card.spentUsd > 0) lines.push(["Spent", `about $${card.spentUsd < 0.01 ? card.spentUsd.toFixed(4) : card.spentUsd.toFixed(2)} since the proxy started`]);
  if (card.noUndo) lines.push(["Undo", `not possible. ${one(card.noUndo)}`]);
  else if (card.undo && card.changed) lines.push(["To go back", `${card.undoBy === "command" ? "" : 'say "undo that" to the agent, or '}run "stingyroute undo" in the project folder`]);
  return { title: card.project ? `${one(card.project)} · ${card.agent}` : `${card.agent} ${card.id}`, status, tone: card.state === "waiting" || card.tested === "failed" ? "bad" : card.state === "working" ? "ok" : "", lines };
}

export function printCards(cards, log = console.log) {
  if (!cards.length) return void log("No agents seen lately. Claude Code sessions show up here with the StingyRoute plugin, and other agents while they use the running proxy.");
  for (const card of cards) {
    const { title, status, lines } = cardText(card);
    log(`${title}\n  ${status}`);
    for (const [label, text] of lines) log(`  ${label}: ${text}`);
    log("");
  }
}
