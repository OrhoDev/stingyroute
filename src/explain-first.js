// "Explain first" (settings.explainFirst): before Claude changes files for a new request, the user gets a popup that says
// in plain words what will change. A file that was not in the explanation, or a command that is hard to undo, asks again.
// Claude writes the explanation. The file list is checked against what it really edits, because an explanation can be wrong.
import crypto from "node:crypto";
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

export function fullPath(file, cwd) {
  const folder = /[\\/]$/.test(file);
  const resolved = path.resolve(cwd || ".", file).replace(/\\/g, "/");
  return (process.platform === "win32" ? resolved.toLowerCase() : resolved) + (folder && !resolved.endsWith("/") ? "/" : "");
}
export const covers = (files, file) => files.some((own) => own === file || (own.endsWith("/") && file.startsWith(own)));

// Whether a file belongs to the user, and not to the temporary folder or to Claude itself.
export const isUsers = (file, cwd) => !isPrivate(fullPath(file, cwd), cwd);
export const canChange = (tool) => FILE_TOOLS.has(tool) || SHELL_TOOLS.has(tool) || tool === "apply_patch";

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
  [/\b(?:DROP|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA)\b|\bALTER\s+TABLE\b[^;]*\bDROP\s+COLUMN\b|\bDELETE\s+FROM\s+[\w."`]+\s*(?:;|["']|$)|\.dropDatabase\(|\.deleteMany\(\s*(?:\{\s*\})?\s*\)/i, "deletes data from a database"],
  [/\b(?:npm|pnpm|yarn)\s+publish\b(?![^|;&\n]*--dry-run)/, "publishes a package for everyone"],
];
const EMPTIES = "wipes a database, so everything stored in it is lost";
const REMOVES = "deletes something from your online services";
const LIVE = "puts a new version online, where everyone can see it";
// The same for tools that are run by name. These are looked for in each part of a command, outside quoted text.
const RISKY_TOOLS = [
  [/\b(?:migrate:(?:fresh|reset|refresh)|db:(?:wipe|drop|reset|purge|schema:load)|db:migrate:undo:all|schema:drop|doctrine:(?:database|schema):drop|pg:reset)\b/, EMPTIES],
  [/\bprisma\s+(?:migrate\s+reset|db\s+push\b.*--(?:accept-data-loss|force-reset))|\bsupabase\s+db\s+reset|\bdrizzle-kit\s+push\b.*--force|\bknex\s+migrate:rollback\b.*--all|\balembic\s+downgrade\s+base|\bflyway\b.*\sclean\b|\bwp\s+db\s+(?:reset|drop)/, EMPTIES],
  [/\bmanage\.py\s+(?:flush|reset_db)|(?:^|\s)dropdb\s|\bredis-cli\b.*\bflush(?:all|db)\b/i, EMPTIES],
  [/\b(?:docker|podman)(?:-compose|\s+compose)\b.*\sdown\b.*\s(?:-\w*v\w*|--volumes)\b|\b(?:docker|podman)\s+volume\s+(?:rm|prune)|\b(?:docker|podman)\s+system\s+prune\b.*--volumes/, "deletes stored data of your containers, often including databases"],
  [/\b(?:terraform|tofu|pulumi|cdk|sst|serverless)\s+(?:destroy|remove)\b|\bterraform\b.*\s-destroy\b|\bpulumi\s+down\b/, "deletes your online servers and databases"],
  [/\baws\s+s3\s+(?:rm\b.*--recursive|rb\b)|\baws\s+[\w-]+\s+(?:delete|terminate)-|\bgsutil\b.*\s(?:rm|rb)\b|\b(?:gcloud|az|doctl|neonctl|neon|kubectl|railway|supabase|planetscale|pscale|turso)\b.*\s(?:delete|destroy|down)\b|\b(?:fly|flyctl|heroku)\b.*(?:\s|:)destroy\b|\b(?:vercel|netlify)\b.*(?:\s(?:rm|remove)\b|sites:delete)|\bwrangler\b.*\s(?:delete|drop)\b/, REMOVES],
  [/\bgh\s+(?:repo|release|secret)\s+delete\b/, "deletes something from GitHub"],
  [/\bgh\s+repo\s+(?:create\b.*--public|edit\b.*--visibility[\s=]+public)\b/, "makes your code public"],
  [/\bgit\s+(?:stash\s+(?:drop|clear)|branch\b.*\s-D\b)/, "throws away changes that are saved only on this computer"],
  [/\bvercel\b.*\s--prod\b|\bnetlify\s+deploy\b.*\s(?:--prod|-p)\b|\bfirebase\s+deploy\b|\b(?:fly|flyctl|wrangler|sst)\s+deploy\b|\brailway\s+up\b|\bgcloud\s+(?:app|run|functions)\s+deploy\b|\bgit\s+push\s+(?:heroku|production|dokku)\b|\beas\s+submit\b/, LIVE],
  [/\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/, "publishes a package for everyone"],
  [/\bdel\s+(?:\/\w\s+)*\/s\b|\brd\s+(?:\/\w\s+)*\/s\b/i, "deletes a folder and everything in it"],
  [/\bmkfs\b|\bdd\b.*\sof=\/dev\/|\bdiskutil\s+erase/i, "erases a disk"],
];
// A shell inside the command runs its quoted text, so that text counts there.
const RUNS_TEXT = /\b(?:bash|sh|zsh|pwsh|powershell|cmd|ssh|eval)(?:\.exe)?\s/i;
const TRIAL = /\s(?:--dry-run|--help|-h|--noop|--what-if)\b/;
// The separate commands in a command line, without quoted text and text that is only written to a file.
export function commandParts(text) {
  const bare = RUNS_TEXT.test(text) ? text.replace(/["']/g, " ") : text
    .replace(/(<<-?\s*(["']?)(\w+)\2[^\n]*\n)[\s\S]*?\n\s*\3(?=\s|$)/g, "$1")
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, " ");
  return bare.replace(/\\\r?\n/g, " ").split(/[;&|\n]+/);
}
function toolRisk(text) {
  for (const part of commandParts(text)) {
    // Looking for a word or printing it does nothing.
    if (TRIAL.test(part) || /^\s*(?:grep|rg|echo|printf|cat|man|which|git\s+(?:commit|log|grep|show|diff))\s/.test(part)) continue;
    const found = RISKY_TOOLS.find(([pattern]) => pattern.test(part));
    if (found) return found[1];
  }
  return "";
}
const BUILD_FOLDERS = /^(?:\.\/)?(?:[\w.-]+\/)*(?:node_modules|dist|build|coverage|\.next|\.cache|__pycache__)\/?$/;

// Clearing what a build made, and looking for or printing a word, is everyday work, so those parts of a command are left
// out. When a command cannot be split with certainty, or its text may be handed on and run, nothing is left out.
const PIECE = /(?:"[^"\\\n]*(?:\\[^"\n][^"\\\n]*)*"|'[^'\n]*'|\\(?![;&|\n"'])|[^;&|\n"'\\(){}])+|[;&|\n]+/g;
const LOOKS = /^\s*(?:grep|rg|echo|printf|cat|git\s+(?:commit|log|grep|show|diff))\s/;
const ONLY_SHOWS = /^\s*(?:grep|rg|cat|head|tail|wc|sort|uniq|cut|less)\b/;
function withoutHarmless(command) {
  const text = command.replace(/\s2>\s*(?:&1|\/dev\/null)(?=[\s;&|]|$)/g, "");
  const pieces = text.match(PIECE) || [];
  if (pieces.join("") !== text || pieces.some((piece) => /^\s*(?:for|while|until|if|case|select|do|then|else)\b/.test(piece))) return command;
  const separates = (piece) => /^[;&|\n]/.test(piece);
  const handedOn = (at) => {
    for (let i = at + 1; i < pieces.length && /^\|(?!\|)/.test(pieces[i]); i += 2) if (!ONLY_SHOWS.test(pieces[i + 1] || "")) return true;
    return false;
  };
  const harmless = (piece, at) => {
    const cleared = /^\s*rm\s+(?:-\w+\s+)+([^<>$`]+)$/.exec(piece);
    if (cleared) return cleared[1].trim().split(/\s+/).every((target) => BUILD_FOLDERS.test(target));
    const bare = piece.replace(/"[^"]*"|'[^']*'/g, "");
    return LOOKS.test(piece) && !/[<>]/.test(bare) && !/`|\$\(/.test(piece) && !handedOn(at);
  };
  return pieces.map((piece, at) => (!separates(piece) && harmless(piece, at) ? " " : piece)).join("");
}

export function riskOf(command) {
  const text = String(command || "");
  const left = withoutHarmless(text);
  return RISKY.find(([pattern]) => pattern.test(left))?.[1] || toolRisk(text);
}

// The same for a connector. SQL counts only when it is the whole value, so a search for "how to drop a table" does not,
// and neither does text inside the SQL.
const SQL_RISKS = [
  [/^(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)\b|TRUNCATE\b|ALTER\s+TABLE\b.*\bDROP\s+COLUMN\b|DELETE\s+FROM\b(?!.*\bWHERE\b))/is, "deletes data from a database"],
  [/^UPDATE\b(?=.*\bSET\b)(?!.*\bWHERE\b)/is, "changes every row of a database table"],
];
const ONLY_LOOKS_UP = /(?:^|_)(?:search|find|docs?|explain|validate|format|lint)(?:_|$)/;
const REMOVES_WHOLE = /(?:^|_)(?:delete|drop|destroy|remove|wipe|truncate|reset|purge)_(?:\w+_)?(?:project|database|db|branch|table|collection|schema|bucket|instance|cluster|volume|service|app|site|repo|repository)s?$/;
const HOLDS_SQL = /sql|query|queries|statement|command|script|migration/i;
// The texts of a call that are meant to be run, and not, for example, the text of a message.
const toRun = (value, runs = false, depth = 0) => {
  if (typeof value === "string") return runs ? [value] : [];
  if (!value || typeof value !== "object" || depth > 4) return [];
  return Object.entries(value).flatMap(([key, item]) => toRun(item, runs || HOLDS_SQL.test(key), depth + 1));
};
export function connectorRisk(tool, input) {
  if (!/^mcp__/.test(tool) || /^mcp__.*stingyroute/i.test(tool)) return "";
  const action = tool.split("__").at(-1).replace(/([a-z])([A-Z])/g, "$1_$2").replace(/-/g, "_").toLowerCase();
  if (ONLY_LOOKS_UP.test(action)) return "";
  if (REMOVES_WHOLE.test(action)) return REMOVES;
  if (/(?:^|_)delete_many$/.test(action) && !Object.keys(input?.filter || {}).length) return SQL_RISKS[0][1];
  for (const text of toRun(input)) {
    const bare = text.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
    for (const statement of bare.split(";")) {
      const found = SQL_RISKS.find(([pattern]) => pattern.test(statement.trim()));
      if (found) return found[1];
    }
  }
  return "";
}

const UNQUOTED = /^["']|["']$/g;

// Whether a shell command writes to the project. It only has to notice the usual ways, because Claude Code also lists
// what a command changed after it ran.
export function shellWrites(command, cwd) {
  const text = withoutHarmless(String(command || ""));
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
export const UNDO_TOOL = "undo_change";
export const SESSION_NOTE = `StingyRoute: the user turned on "explain first". They approve changes in one place, the window that ${EXPLAIN_TOOL} opens, and not in chat. This is the user's own choice, so it goes before any skill or workflow that wants approval of an idea, a design, a design document or a plan. When such a step comes up, do not ask in chat and do not write a document only to have it approved: look at the code, decide on the approach, then call ${EXPLAIN_TOOL} (load it with ToolSearch if you do not have it). A yes there is the approval for that step too. Other parts of a skill, such as testing, still apply. When something is unclear, choose the sensible option and say so in "changes", because the user can correct it in the window. Ask a question first only if a wrong guess would be costly or hard to undo. It is for changes to the user's own files. Do not call it only to run a command, such as tests, an install, a commit, or a build that first deletes its own output folder: just run it. StingyRoute stops a risky command by itself and then tells you to call it. If the user asks to brainstorm, plan or discuss, do that in chat as usual. When the user wants to undo or go back, call ${UNDO_TOOL} instead of undoing it by hand.`;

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
  const lost = connectorRisk(tool, input);
  if (lost) return { entries, verdict: ask(`Hard to undo: this ${lost}.\n\n${plain(tool.replace(/^mcp__/, "").replace(/__/g, ": "), 80)}: ${plain(toRun(input).join(" ") || JSON.stringify(input ?? {}), 300)}`) };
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
    return { entries: [...kept, { session, prompt, title: plain(input?.title || "", 120), files, hard: input?.undo !== "easy", refused: 0, cwd, at: now }].slice(-KEEP_MAX), message: "" };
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

// Codex cannot show a popup from a hook. There the hook holds a change back, and the MCP tool itself asks the user.
// The ref ties the answer to the session that was held back, because an MCP server is not told which session calls it.
export const refOf = (session) => crypto.createHash("sha256").update(`explain:${session}`).digest("hex").slice(0, 12);

export const UNDO_SCHEMA = {
  name: UNDO_TOOL,
  description: "Put the user's files back to how they were before the last change, from the safety copy that StingyRoute made. Use it when the user wants to undo, revert or go back, also when a command changed or deleted the files. It shows the user what would change and asks them first.",
  inputSchema: { type: "object", properties: {} },
};

export const ASKING_SCHEMA = {
  ...EXPLAIN_SCHEMA,
  // It only asks and remembers the answer, so the app need not ask whether it may run.
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    ...EXPLAIN_SCHEMA.inputSchema,
    properties: { ...EXPLAIN_SCHEMA.inputSchema.properties, ref: { type: "string", description: "The code from StingyRoute's message, which ties the answer to this session" } },
    required: [...EXPLAIN_SCHEMA.inputSchema.required, "ref"],
  },
};

const askWith = (session) => `Call the StingyRoute tool ${EXPLAIN_TOOL} with ref "${refOf(session)}": a title, the changes in plain words for someone who does not read code, and every file you expect to touch.`;
const NO_TOOL = `If you do not have that tool, stop and tell the user that StingyRoute's MCP server is not connected, and that "stingyroute explain off" turns this off.`;

export const askingNote = (session) => `StingyRoute: the user turned on "explain first". Before you change files, they want to know in plain words what will change. ${askWith(session)} It asks the user, so do not ask for approval in chat as well. ${NO_TOOL}`;

export const patchFiles = (patch) => [...String(patch || "").matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)].map((match) => match[1]);

// Judges one Codex tool call. Returns { entries, reason }, where reason is empty when the call may run.
export function holdBack(all, { session, prompt, tool, input, cwd, now }) {
  const old = all.find((entry) => entry.session === session) || { session, files: [], refused: 0 };
  const command = input?.command;
  const patched = patchFiles(Array.isArray(command) ? command.join("\n") : command);
  const hold = (why) => ({
    entries: [...all.filter((entry) => entry.session !== session), { ...old, cwd, at: old.title ? old.at : now }].slice(-KEEP_MAX),
    reason: `StingyRoute: ${why} ${askWith(session)} Then make the change. The user turned this on, so do not work around it. ${NO_TOOL}`,
  });
  // An answer comes without the request it belongs to, so it counts for the request in which the next change comes.
  const mine = old.prompt === null || old.prompt === prompt;
  const entries = old.prompt === null ? all.map((entry) => (entry === old ? { ...old, prompt } : entry)) : all;
  const agreed = Boolean(old.title) && (mine || now - old.at <= FOLLOW_UP_MS);
  if (tool === "apply_patch" || patched.length) {
    const files = patched.filter((file) => !isPrivate(fullPath(file, cwd), cwd));
    if (patched.length && !files.length) return { entries, reason: "" };
    const extra = files.filter((file) => !covers(old.files, fullPath(file, cwd)));
    if (agreed && files.length && !extra.length) return { entries, reason: "" };
    return hold(agreed && extra.length ? `the user has not agreed to a change of ${extra.slice(0, LIST_MAX).map((file) => shown(file, cwd)).join(", ")}. Explain again, with all files.` : "the user wants to know what will change before you change files.");
  }
  const risk = SHELL_TOOLS.has(tool) ? riskOf(command) : connectorRisk(tool, input);
  if (!risk && !SHELL_TOOLS.has(tool)) return { entries, reason: "" };
  if (risk && !(old.title && old.hard && mine)) return hold(`this command ${risk}, which is hard to undo. Say so in the changes, and set undo to "hard".`);
  if (risk || agreed || !shellWrites(command, cwd)) return { entries, reason: "" };
  return hold("the user wants to know what will change before you change files.");
}

// What the user sees when the MCP tool asks, and the answers to choose from.
export const ANSWERS = ["Go ahead", "Explain more", "Stop"];
export const askingText = (input, cwd) => `${popup(input, cwd).replace(/^Claude wants to: /, "").replace("(Claude's guess)", "(a guess)")}\n\nShould I go ahead?`;
export const canExplain = (input) => typeof input?.title === "string" && Boolean(input.title.trim()) && texts(input.changes).length > 0 && texts(input.files).length > 0;
