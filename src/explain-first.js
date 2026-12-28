// "Explain first" (settings.explainFirst): before Claude changes files for a new request, the user gets a popup that says
// in plain words what will change. A file that was not in the explanation, or a command that is hard to undo, asks again.
// Claude writes the explanation. The file list is checked against what it really edits, because an explanation can be wrong.
import os from "node:os";
import path from "node:path";

export const EXPLAIN_TOOL = "explain_change";
const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const KEEP_MAX = 100;
const KEEP_MS = 24 * 60 * 60 * 1000;
// A short follow-up such as "yes" is a new request too. The files already agreed on stay open this long.
const FOLLOW_UP_MS = 30 * 60 * 1000;
// Claude is asked this often to explain. After that the edit itself goes to the user, so that work never gets stuck.
const REFUSALS = 2;
const LIST_MAX = 12;

export const EXPLAIN_SCHEMA = {
  name: EXPLAIN_TOOL,
  description: "Show the user a popup that says what you are about to change, and wait for their yes or no. Call it once per request, before the first file change. Write for someone who does not read code: say what will be different for the people who use the product.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "What this changes, in at most 10 plain words, such as: Customers can cancel a booking" },
      changes: { type: "array", items: { type: "string" }, description: "1 to 5 short sentences on what will be different. No code, no file names" },
      details: { type: "array", items: { type: "string" }, description: "Only when the user asked for more: up to 10 sentences that go deeper, with an example of what a person using the product does and sees" },
      files: { type: "array", items: { type: "string" }, description: "Every file you expect to create, edit or delete. End a folder with / to include all of it" },
      mayAffect: { type: "array", items: { type: "string" }, description: "Other parts of the product that could behave differently. Leave out if there are none" },
      undo: { type: "string", enum: ["easy", "hard"], description: "hard if it deletes data, changes a database or reaches the outside world" },
    },
    required: ["title", "changes", "files", "undo"],
  },
};

const isExplain = (tool) => tool === EXPLAIN_TOOL || (/^mcp__.*stingyroute/i.test(tool) && tool.endsWith(`__${EXPLAIN_TOOL}`));
const texts = (value) => (Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item.trim());
// One line, without control characters, which could redraw the popup.
const plain = (value, max = 200) => {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

function fullPath(file, cwd) {
  const folder = /[\\/]$/.test(file);
  const resolved = path.resolve(cwd || ".", file).replace(/\\/g, "/");
  return (process.platform === "win32" ? resolved.toLowerCase() : resolved) + (folder && !resolved.endsWith("/") ? "/" : "");
}
const covers = (files, file) => files.some((own) => own === file || (own.endsWith("/") && file.startsWith(own)));

function shown(file, cwd) {
  const relative = path.relative(cwd || ".", path.resolve(cwd || ".", file)).replace(/\\/g, "/");
  return plain(relative && !relative.startsWith("..") ? relative + (/[\\/]$/.test(file) ? "/" : "") : file, 120);
}

// Claude's own notes, plans and scratch files are not the user's project.
function isPrivate(file, cwd) {
  const inside = (folder) => file.startsWith(fullPath(`${folder}/`, cwd));
  if (cwd && inside(cwd)) return false;
  return inside(os.tmpdir()) || inside(path.join(os.homedir(), ".claude"));
}

// Commands that are hard to undo, with what they do.
const RISKY = [
  [/\brm\s+(?:-\S+\s+)*-\w*[rR]|\bRemove-Item\b(?=[^|;&\n]*\s-r)|\brmdir\s+\/s|\bfind\b[^|;&\n]*\s-delete\b/i, "deletes a folder and everything in it"],
  [/\bgit\s+(?:-\S+\s+)*(?:reset\s+--hard|clean\s+-\w*f|checkout\s+(?:--\s+)?\.(?:\s|$)|restore\s+\.(?:\s|$))/, "throws away changes that are not saved in git"],
  [/\bgit\s+push\b[^|;&\n]*(?:\s--force(?!-with-lease)|\s-f\b)/, "overwrites history on the server"],
  [/\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA)\b|\bDELETE\s+FROM\s+[\w."`]+\s*(?:;|["']|$)/i, "deletes data from a database"],
  [/\b(?:npm|pnpm|yarn)\s+publish\b(?![^|;&\n]*--dry-run)/, "publishes a package for everyone"],
];
const BUILD_FOLDERS = /^(?:\.\/)?(?:[\w.-]+\/)*(?:node_modules|dist|build|coverage|\.next|\.cache|__pycache__)\/?$/;

export function riskOf(command) {
  const text = String(command || "");
  const found = RISKY.find(([pattern]) => pattern.test(text));
  if (!found) return "";
  // Clearing what a build made is everyday work.
  const only = /^\s*rm\s+((?:-\w+\s+)+)([^|;&<>$`\n]+)$/.exec(text);
  if (only && only[2].trim().split(/\s+/).every((target) => BUILD_FOLDERS.test(target))) return "";
  return found[1];
}

const UNQUOTED = /^["']|["']$/g;

// Whether a shell command writes to the project. It only has to notice the usual ways, because Claude Code also lists
// what a command changed after it ran.
export function shellWrites(command, cwd) {
  const text = String(command || "");
  // What a program is given as text is not shell, apart from the file it is sent to.
  const targets = [];
  const bare = text
    .replace(/(<<-?\s*(["']?)(\w+)\2[^\n]*\n)[\s\S]*?\n\s*\3(?=\s|$)/g, "$1")
    .replace(/(>\s*|\btee\s+(?:-a\s+)?)("[^"\n]+"|'[^'\n]+')/g, (_, __, target) => { targets.push(target); return " "; })
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, " ");
  for (const [, target] of bare.matchAll(/(?:^|[^<>&=-])>{1,2}\|?\s*([^\s;&|<>()]+)/g)) targets.push(target);
  for (const [, target] of bare.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>()-][^\s;&|<>()]*)/g)) targets.push(target);
  const ours = (target) => {
    const name = target.replace(UNQUOTED, "");
    return !/^(?:\/dev\/|nul$|\$null$|\/tmp\/|\$TMP|\$env:TEMP)/i.test(name) && !isPrivate(fullPath(name, cwd), cwd);
  };
  if (targets.some(ours)) return true;
  if (/\bsed\s+(?:-\S+\s+)*(?:-\w*i|--in-place)|\bperl\s+-\w*i|\b(?:Set-Content|Add-Content|Out-File|New-Item|Move-Item|Copy-Item|Remove-Item|Rename-Item)\b|\bgit\s+(?:apply|am|mv|rm)\b|(?:^|[;&|]\s*)patch\s/i.test(bare)) return true;
  if (/(?:^|[;&|\n]\s*)(?:mv|cp|rm|touch)\s/.test(bare)) return !/^\s*rm\s+(?:-\w+\s+)*[^|;&<>\n]+$/.test(text) || !text.trim().split(/\s+/).slice(1).every((part) => part.startsWith("-") || BUILD_FOLDERS.test(part));
  return /\b(?:writeFile|appendFile|createWriteStream|write_text|write_bytes)|\bopen\([^)\n]*,\s*["'][wax]/.test(text);
}

function popup(input, cwd) {
  const files = texts(input.files);
  const lines = [`Claude wants to: ${plain(input.title, 120)}`, "", ...texts(input.changes).slice(0, 5).map((item) => `  - ${plain(item)}`)];
  const details = texts(input.details).slice(0, 10);
  if (details.length) lines.push("", "In more detail:", ...details.map((item) => `  - ${plain(item)}`));
  const affects = texts(input.mayAffect).slice(0, 5).map((item) => plain(item, 80));
  if (affects.length) lines.push("", `Could also affect (Claude's guess): ${affects.join(", ")}`);
  lines.push("", `Files (${files.length}): ${files.slice(0, LIST_MAX).map((file) => shown(file, cwd)).join(", ")}${files.length > LIST_MAX ? `, and ${files.length - LIST_MAX} more` : ""}`);
  lines.push(`Hard to undo: ${input.undo === "easy" ? "no" : "yes"}`);
  return lines.join("\n");
}

const deny = (reason) => ({ decision: "deny", reason });
const ask = (reason) => ({ decision: "ask", reason });
const HOW = `Call the StingyRoute tool ${EXPLAIN_TOOL} first (load it with ToolSearch if you do not have it): a title, the changes in plain words for someone who does not read code, and every file you expect to touch. Then make the change. The user turned this on, so do not work around it with a shell command.`;

// Told to Claude when a session starts, so that a skill with an approval step of its own does not ask a second time in chat.
export const SESSION_NOTE = `StingyRoute: the user turned on "explain first". They approve changes in one place, the window that ${EXPLAIN_TOOL} opens, and not in chat. This is the user's own choice, so it goes before any skill or workflow that wants approval of an idea, a design, a design document or a plan. When such a step comes up, do not ask in chat and do not write a document only to have it approved: look at the code, decide on the approach, then call ${EXPLAIN_TOOL} (load it with ToolSearch if you do not have it). A yes there is the approval for that step too. Other parts of a skill, such as testing, still apply. When something is unclear, choose the sensible option and say so in "changes", because the user can correct it in the window. Ask a question first only if a wrong guess would be costly or hard to undo. If the user asks to brainstorm, plan or discuss, do that in chat as usual.`;

// Judges one tool call before it runs. Returns { entries, verdict }, where verdict is null when nothing is to be asked.
export function beforeCall(all, { session, prompt, tool, input, cwd, now }) {
  // An agreement noted without its request belongs to the request in which the next call comes.
  const entries = all.map((entry) => (entry.session === session && entry.prompt === null ? { ...entry, prompt } : entry));
  const old = entries.find((entry) => entry.session === session) || { session, files: [], refused: 0 };
  const kept = entries.filter((entry) => entry.session !== session && now - Number(entry.at || 0) <= KEEP_MS);
  const save = (change, verdict) => ({ entries: [...kept, { ...old, ...change, at: now }].slice(-KEEP_MAX), verdict });
  const pass = { entries, verdict: null };
  const unexplained = (what, detail) => {
    const refused = old.refusedFor === prompt ? old.refused : 0;
    if (refused < REFUSALS) return save({ refused: refused + 1, refusedFor: prompt }, deny(`StingyRoute: the user wants to know what will change before you change files. ${HOW}`));
    return { entries, verdict: ask(`Claude did not explain this change.\n\n${what}: ${plain(detail, 300)}`) };
  };
  if (isExplain(tool)) {
    if (typeof input?.title !== "string" || !input.title.trim() || !texts(input.changes).length || !texts(input.files).length) return { entries, verdict: deny(`StingyRoute: ${EXPLAIN_TOOL} needs a title, at least one change and at least one file.`) };
    return { entries, verdict: ask(popup(input, cwd)) };
  }
  if (SHELL_TOOLS.has(tool)) {
    const risk = riskOf(input?.command);
    if (risk) return { entries, verdict: ask(`Hard to undo: this command ${risk}.\n\n${plain(input.command, 300)}`) };
    const agreed = old.title && (old.prompt === prompt || now - old.at <= FOLLOW_UP_MS);
    if (agreed || !shellWrites(input?.command, cwd)) return pass;
    return unexplained("It wants to run a command that changes files", input.command);
  }
  const target = input?.file_path || input?.notebook_path;
  if (!FILE_TOOLS.has(tool) || typeof target !== "string") return pass;
  const file = fullPath(target, cwd);
  if (isPrivate(file, cwd)) return pass;
  const sameRequest = old.prompt === prompt;
  if (covers(old.files, file) && (sameRequest || now - old.at <= FOLLOW_UP_MS)) return pass;
  if (old.title && sameRequest) {
    return { entries, verdict: ask(`This was not in Claude's explanation.\n\nClaude said: ${old.title}\nNow it also wants to change: ${shown(target, cwd)}`) };
  }
  return unexplained("It wants to change", shown(target, cwd));
}

// Notes a call that ran, which means that the user said yes. Returns { entries, message }.
export function afterCall(entries, { session, prompt, tool, input, response, cwd, now }) {
  const old = entries.find((entry) => entry.session === session);
  const kept = entries.filter((entry) => entry.session !== session);
  if (isExplain(tool)) {
    const files = texts(input?.files).map((file) => fullPath(file, cwd));
    return { entries: [...kept, { session, prompt, title: plain(input?.title || "", 120), files, refused: 0, at: now }].slice(-KEEP_MAX), message: "" };
  }
  const target = input?.file_path || input?.notebook_path;
  if (FILE_TOOLS.has(tool) && typeof target === "string") {
    const file = fullPath(target, cwd);
    if (isPrivate(file, cwd)) return { entries, message: "" };
    // An unexplained edit the user allowed opens that file, and no other.
    const files = old?.title && covers(old.files, file) ? old.files : [...(old?.files || []), file].slice(-500);
    return { entries: [...kept, { ...old, ...(old?.title ? {} : { prompt }), session, files, at: now }].slice(-KEEP_MAX), message: "" };
  }
  // Claude Code lists what a command changed in a git project, when it can.
  const diff = SHELL_TOOLS.has(tool) ? response?.bashEditDiff : null;
  if (!diff || diff.shared || !old?.title) return { entries, message: "" };
  const changed = [...new Set(["changedFiles", "createdFiles", "deletedFiles"].flatMap((name) => texts(diff[name])))];
  const extra = changed.filter((name) => !covers(old.files, fullPath(name, cwd)));
  return { entries, message: extra.length ? `StingyRoute: a command changed files that were not in Claude's explanation: ${extra.slice(0, LIST_MAX).map((name) => shown(name, cwd)).join(", ")}${extra.length > LIST_MAX ? `, and ${extra.length - LIST_MAX} more` : ""}` : "" };
}

// Nobody can answer a popup in a background run, and in plan mode Claude Code holds edits back itself.
export const canAsk = (payload, env = process.env) => env.CLAUDE_CODE_SESSION_ATTENDED !== "0" && !/^sdk-/.test(env.CLAUDE_CODE_ENTRYPOINT || "") && !["dontAsk", "plan"].includes(payload?.permission_mode);
