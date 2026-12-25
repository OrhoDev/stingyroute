// Deterministic filters for common CLI output, applied by the PostToolUse hook before the text enters the transcript.
// Every filter keeps lines it does not recognize, and returns null when the text is not in the expected shape.
// `lossy` means information was dropped, so the caller keeps a recoverable copy of the raw output.

const MIN_CHARS = 600;
const GREP_LINE_MAX = 240;
const GREP_CONTEXT_PER_FILE = 20;
const GREP_REPEAT_MAX = 3;
const FIND_PER_DIR_MAX = 100;
const NOISE_DIRS = ["node_modules", ".git", "__pycache__"];

const DIFF = /^(?:diff --git |@@ -\d|\+\+\+ |--- a\/)/m;
const FILE_PRINTERS = /^(?:cat|type|head|tail|sed|awk|less|more|bat|jq|Get-Content|gc)\b/i;
const LINT_RUNNERS = /\b(?:eslint|tsc|ruff|cargo|clippy|rustc|lint|typecheck|type-check|check|build|npm|npx|pnpm|yarn|bun|make)\b/i;

function lines(text) {
  return text.split(/\r?\n/);
}

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

// Returns the single command being run, or null when pipes, chains or redirects could mix other output in.
export function simpleCommand(command) {
  let text = String(command || "").trim();
  text = text.replace(/^(?:cd|Set-Location)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i, "");
  text = text.replace(/\s*\|\s*(?:head|tail)(?:\s+-n)?(?:\s+-?\d+)?\s*$/, "").replace(/\s*2>(?:&1|\/dev\/null|\$null)/g, "");
  text = text.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "").trim();
  const unquoted = text.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  return /[|;&<>`\n]|\$\(/.test(unquoted) ? null : text;
}

const GIT = /^git(?:\s+(?:-C\s+(?:"[^"]*"|\S+)|--no-pager|-c\s+\S+))*\s+/;

function commandKind(command) {
  if (!command) return null;
  if (GIT.test(command)) {
    const rest = command.replace(GIT, "");
    if (/^status\b/.test(rest)) return "git-status";
    if (/^log\b/.test(rest)) return "git-log";
    return null;
  }
  if (/^(?:grep|egrep|fgrep|rg|git\s+grep)\b/.test(command)) return /\s--(?:json|null)\b|\s-[a-zA-Z]*Z/.test(command) ? null : "grep";
  if (/^find\s/.test(command)) return /\s-(?:exec|execdir|printf|print0|ls|fprint|delete)\b/.test(command) ? null : "find";
  if (/^tree\b/.test(command)) return "tree";
  if (/^ls\b/.test(command)) return "ls";
  return null;
}

// git status, long format.
export function filterGitStatus(text) {
  if (!/^(?:On branch |HEAD detached |interactive rebase in progress|Not currently on any branch)/m.test(text)) return null;
  const out = [];
  let section = null;
  let lossy = false;
  const flush = () => {
    if (!section) return;
    const groups = new Map();
    for (const { status, file } of section.entries) {
      const slash = file.lastIndexOf("/", file.length - 2);
      const dir = file.includes(" -> ") || slash < 0 ? "" : file.slice(0, slash + 1);
      push(groups, `${status}\0${dir}`, file.slice(dir.length));
    }
    out.push(`${section.title} (${section.entries.length}):`);
    for (const [key, names] of groups) {
      const [status, dir] = key.split("\0");
      const label = [status, dir].filter(Boolean).join(" ");
      out.push(`  ${label ? `${label}: ` : ""}${names.join(", ")}`);
    }
    section = null;
  };
  for (const line of lines(text)) {
    const title = /^(Changes to be committed|Changes not staged for commit|Untracked files|Unmerged paths|Ignored files):$/.exec(line);
    if (title) {
      flush();
      section = { title: title[1], entries: [] };
      continue;
    }
    if (/^\s+\(use "git [^)]*\)$/.test(line) || /^\s+\(commit or discard the untracked[^)]*\)$/.test(line)) continue;
    if (section && line.startsWith("\t")) {
      const entry = /^\t(?:(modified|new file|deleted|renamed|copied|typechange|both modified|both added|both deleted|added by us|added by them|deleted by us|deleted by them):\s+)?(.*)$/.exec(line);
      section.entries.push({ status: entry[1] || "", file: entry[2] });
      continue;
    }
    if (!line.trim()) continue;
    flush();
    out.push(line);
  }
  flush();
  return { text: out.join("\n"), lossy };
}

// git log, default format. Stat lines and anything else outside the header and message are kept as they are.
export function filterGitLog(text) {
  if (!/^commit [0-9a-f]{40}/m.test(text) || DIFF.test(text)) return null;
  const out = [];
  let commit = null;
  let lossy = false;
  const flush = () => {
    if (!commit) return;
    out.push([commit.hash, commit.date, commit.author, commit.refs, commit.subject].filter(Boolean).join(" "), ...commit.extra);
    commit = null;
  };
  for (const line of lines(text)) {
    const head = /^commit ([0-9a-f]{40})( \(.*\))?$/.exec(line);
    if (head) {
      flush();
      commit = { hash: head[1].slice(0, 9), refs: (head[2] || "").trim(), author: "", date: "", subject: "", extra: [] };
      continue;
    }
    if (!commit) {
      if (line.trim()) out.push(line);
      continue;
    }
    let match;
    if ((match = /^Author:\s+(.*?)(?:\s+<[^>]*>)?$/.exec(line))) commit.author = `${match[1]}:`;
    else if ((match = /^(?:Author)?Date:\s+(.*)$/.exec(line))) {
      const date = /^\w{3} (\w{3}) +(\d+) [\d:]+ (\d{4})/.exec(match[1]);
      commit.date = date ? `${date[3]} ${date[1]} ${date[2]}` : match[1];
    } else if (/^Merge: /.test(line)) continue;
    else if (line.startsWith("    ")) {
      if (!commit.subject) commit.subject = line.trim();
      else if (line.trim()) lossy = true;
    } else if (line.trim()) commit.extra.push(line);
  }
  flush();
  return { text: out.join("\n"), lossy };
}

// grep -rn / rg output with `path:line:text` matches and `path-line-text` context.
export function filterGrep(text) {
  const all = lines(text).filter((line) => line.trim());
  const match = /^((?:[A-Za-z]:)?[^:]*?[^:\d][^:]*?):(\d+):(.*)$/;
  const paths = new Set();
  for (const line of all) {
    const hit = match.exec(line);
    if (hit) paths.add(hit[1]);
  }
  if (!paths.size) return null;
  const longestFirst = [...paths].sort((a, b) => b.length - a.length);
  const files = new Map();
  const other = [];
  const repeats = new Map();
  let lossy = false;
  let parsed = 0;
  const clip = (value) => {
    if (value.length <= GREP_LINE_MAX) return value;
    lossy = true;
    return `${value.slice(0, GREP_LINE_MAX)}...`;
  };
  const file = (name) => {
    if (!files.has(name)) files.set(name, { rows: [], seen: new Map(), matches: 0, context: 0, omitted: 0 });
    return files.get(name);
  };
  for (const line of all) {
    if (line === "--") continue;
    const hit = match.exec(line);
    if (hit) {
      parsed += 1;
      const entry = file(hit[1]);
      entry.matches += 1;
      const body = clip(hit[3].trim());
      // Identical matched lines share one row that lists every line number.
      const row = entry.seen.get(body);
      if (row) row.at.push(hit[2]);
      else {
        const next = { at: [hit[2]], body, sep: ":" };
        entry.seen.set(body, next);
        entry.rows.push(next);
      }
      continue;
    }
    const path = longestFirst.find((name) => line.startsWith(`${name}-`));
    const context = path ? /^(\d+)-(.*)$/.exec(line.slice(path.length + 1)) : null;
    if (!context) {
      other.push(line);
      continue;
    }
    parsed += 1;
    const entry = file(path);
    const body = context[2].trim();
    const seen = (repeats.get(body) || 0) + 1;
    repeats.set(body, seen);
    if (!body || seen > GREP_REPEAT_MAX || entry.context >= GREP_CONTEXT_PER_FILE) {
      entry.omitted += 1;
      lossy = true;
      continue;
    }
    entry.context += 1;
    entry.rows.push({ at: [context[1]], body: clip(body), sep: "-" });
  }
  if (parsed < all.filter((line) => line !== "--").length * 0.6) return null;
  const out = [];
  for (const [name, entry] of files) {
    out.push(`${name} (${entry.matches} ${entry.matches === 1 ? "match" : "matches"})`);
    for (const row of entry.rows) {
      const more = row.at.length > 1 ? `  [same text at lines ${row.at.slice(1).join(",")}]` : "";
      out.push(`  ${row.at[0]}${row.sep} ${row.body}${more}`);
    }
    if (entry.omitted) out.push(`  [${entry.omitted} context lines omitted]`);
  }
  return { text: [...out, ...other].join("\n"), lossy };
}

// find output: one path per line.
export function filterFind(text, command = "") {
  const all = lines(text).filter(Boolean);
  if (all.length < 20) return null;
  const isPath = (line) => /[\\/]/.test(line) && !/^find: |: (?:Permission denied|No such file)/.test(line);
  if (all.filter(isPath).length < all.length * 0.9) return null;
  const dirs = new Map();
  const noise = new Map();
  const other = [];
  let lossy = false;
  for (const line of all) {
    if (!isPath(line)) {
      other.push(line);
      continue;
    }
    const parts = line.split("/");
    const at = parts.findIndex((part, i) => i < parts.length - 1 && NOISE_DIRS.includes(part) && !command.includes(part));
    if (at >= 0) {
      const dir = parts.slice(0, at + 1).join("/");
      noise.set(dir, (noise.get(dir) || 0) + 1);
      lossy = true;
      continue;
    }
    const slash = line.lastIndexOf("/");
    push(dirs, line.slice(0, slash + 1), line.slice(slash + 1));
  }
  const out = [];
  for (const [dir, names] of dirs) {
    const kept = names.slice(0, FIND_PER_DIR_MAX);
    if (names.length > kept.length) lossy = true;
    const more = names.length > kept.length ? `, +${names.length - kept.length} more` : "";
    out.push(`${dir || "./"}: ${kept.join(", ")}${more}`);
  }
  for (const [dir, count] of noise) out.push(`${dir}/: [${count} entries omitted]`);
  return { text: [...out, ...other].join("\n"), lossy };
}

// tree output: box drawing becomes indentation, and sibling leaves share a line.
export function filterTree(text) {
  const branch = /^((?:(?:│|\||\s|\u00a0){4})*)(?:├── |└── |\|-- |`-- )(.*)$/;
  const rows = lines(text).map((line) => {
    const hit = branch.exec(line);
    return hit ? { depth: hit[1].length / 4 + 1, name: hit[2] } : { depth: null, name: line };
  });
  if (rows.filter((row) => row.depth !== null).length < 10) return null;
  const out = [];
  let group = null;
  const flush = () => {
    if (group) out.push(`${"  ".repeat(group.depth)}${group.names.join(", ")}`);
    group = null;
  };
  rows.forEach((row, i) => {
    if (row.depth === null) {
      flush();
      if (row.name.trim()) out.push(row.name);
      return;
    }
    const isParent = (rows[i + 1]?.depth ?? 0) > row.depth;
    if (isParent) {
      flush();
      out.push(`${"  ".repeat(row.depth)}${row.name}/`);
    } else if (group?.depth === row.depth) group.names.push(row.name);
    else {
      flush();
      group = { depth: row.depth, names: [row.name] };
    }
  });
  flush();
  return { text: out.join("\n"), lossy: false };
}

// ls -l and ls -R. Plain `ls` is already compact.
export function filterLs(text, command = "") {
  // Dates matter when the listing was requested in time order or with full timestamps.
  if (/\s-[a-zA-Z]*[tu]|--(?:time|sort|full-time)/.test(command)) return null;
  const long = /^([-dlbcps])([rwxsStT-]{9})[.+@]?\s+\d+\s+\S+\s+\S+\s+(\d+(?:\.\d+)?[KMGTP]?)\s+(?:\w{3}\s+\d+\s+[\d:]+|\d{4}-\d\d-\d\d\s+\d\d:\d\d)\s(.+)$/;
  const all = lines(text);
  const longForm = all.filter((line) => long.test(line)).length >= 8;
  const recursive = /\s-[a-zA-Z]*R|--recursive/.test(command);
  if (!longForm && !recursive) return null;
  const out = [];
  let dirs = [];
  let files = [];
  let lossy = false;
  const flush = () => {
    if (dirs.length) out.push(`  dirs: ${dirs.join(", ")}`);
    if (files.length) out.push(`  files: ${files.join(", ")}`);
    dirs = [];
    files = [];
  };
  for (const line of all) {
    const hit = long.exec(line);
    if (hit) {
      const [, type, mode, size, name] = hit;
      lossy = true;
      if (name === "." || name === "..") continue;
      if (type === "d") dirs.push(`${name}/`);
      else files.push(type === "-" ? `${name}${mode.includes("x") ? "*" : ""} (${size})` : name);
    } else if (!line.trim() || /^total \d/.test(line)) {
      continue;
    } else if (/:$/.test(line)) {
      flush();
      out.push(line);
    } else if (!longForm) {
      files.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return { text: out.join("\n"), lossy };
}

// eslint stylish: a file path, then indented `line:col  severity  message  rule` rows.
export function filterEslint(text) {
  const row = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.*?)(?:\s{2,}(\S+))?\s*$/;
  const all = lines(text);
  if (!all.some((line) => row.test(line))) return null;
  const out = [];
  let file = null;
  const flush = () => {
    if (!file) return;
    out.push(file.name);
    for (const [key, at] of file.groups) out.push(`  ${key} @ ${at.join(", ")}`);
    file = null;
  };
  all.forEach((line, i) => {
    const hit = row.exec(line);
    if (hit && file) {
      const [, ln, col, severity, message, rule] = hit;
      push(file.groups, [severity, rule, message].filter(Boolean).join(" "), `${ln}:${col}`);
    } else if (line.trim() && !/^\s/.test(line) && row.test(all[i + 1] || "")) {
      flush();
      file = { name: line, groups: new Map() };
    } else if (line.trim()) {
      flush();
      out.push(line);
    }
  });
  flush();
  return { text: out.join("\n"), lossy: false };
}

function renderGroups(groups) {
  const out = [];
  for (const [key, group] of groups) {
    out.push(`${key} (${group.count})`);
    for (const [file, at] of group.files) out.push(`  ${file}: ${at.join(", ")}`);
    for (const note of group.notes) out.push(`  ${note}`);
  }
  return out;
}

function addDiagnostic(groups, key, file, at, note) {
  if (!groups.has(key)) groups.set(key, { count: 0, files: new Map(), notes: new Set() });
  const group = groups.get(key);
  group.count += 1;
  push(group.files, file, at);
  if (note) group.notes.add(note);
}

// tsc, both `file(1,2): error TS1: msg` and the pretty `file:1:2 - error TS1: msg` form.
export function filterTsc(text) {
  const head = /^(.+?)(?:\((\d+),(\d+)\):|:(\d+):(\d+) -) (error|warning) (TS\d+): (.*)$/;
  const all = lines(text);
  if (!all.some((line) => head.test(line))) return null;
  const groups = new Map();
  const other = [];
  let lossy = false;
  let current = null;
  const flush = () => {
    if (current) addDiagnostic(groups, current.key.join("\n    "), current.file, current.at);
    current = null;
  };
  for (const line of all) {
    const hit = head.exec(line);
    if (hit) {
      flush();
      current = { file: hit[1], at: `${hit[2] || hit[4]}:${hit[3] || hit[5]}`, key: [`${hit[6]} ${hit[7]}: ${hit[8]}`], frame: false };
    } else if (current && /^\s*\d+(?:\s|$)|^\s*~+\s*$/.test(line)) {
      // Pretty-mode code frame: the location already identifies it.
      current.frame = true;
      lossy = true;
    } else if (current && /^\s+\S/.test(line) && !current.frame) {
      current.key.push(line.trim());
    } else if (!line.trim()) {
      continue;
    } else {
      flush();
      other.push(line);
    }
  }
  flush();
  return { text: [...renderGroups(groups), ...other].join("\n"), lossy };
}

// ruff concise: `path:1:2: F401 [*] message`.
function filterRuffConcise(text) {
  const head = /^(.+?):(\d+):(\d+): ([A-Z]+\d+) (.*)$/;
  const all = lines(text);
  if (!all.some((line) => head.test(line))) return null;
  const groups = new Map();
  const other = [];
  for (const line of all) {
    const hit = head.exec(line);
    if (hit) addDiagnostic(groups, `${hit[4]} ${hit[5]}`, hit[1], `${hit[2]}:${hit[3]}`);
    else if (line.trim()) other.push(line);
  }
  return { text: [...renderGroups(groups), ...other].join("\n"), lossy: false };
}

// Block diagnostics from clippy, rustc and ruff's full format: a header, then `--> file:line:col` and a snippet.
function filterBlocks(text) {
  const header = /^(?:(?:error|warning)(?:\[\w+\])?: .+|[A-Z]+\d+ (?:\[\*\] )?.+)$/;
  const location = /^\s*(?:-->|:::) (.+?):(\d+:\d+)\s*$/;
  const groups = new Map();
  const other = [];
  let lossy = false;
  for (const block of text.split(/\r?\n(?:[ \t]*\r?\n)+/)) {
    const rows = lines(block);
    const start = rows.findIndex((line) => header.test(line));
    const spots = rows.map((line) => location.exec(line)).filter(Boolean);
    if (start < 0 || !spots.length) {
      if (block.trim()) other.push(block);
      continue;
    }
    // Progress lines such as "Checking crate" can sit directly above the first diagnostic.
    other.push(...rows.slice(0, start).filter((line) => line.trim()));
    // Labels under the carets carry details such as expected and found types.
    const labels = rows.map((line) => /^\s*(?:\d+\s*)?\|[ \t|_/\\]*(?:\^+|-{2,})[-^ ]*\s(\S.*)$/.exec(line)?.[1]).filter(Boolean);
    const notes = rows.filter((line) => /^\s*(?:= )?help: /.test(line)).map((line) => line.trim().replace(/^= /, ""));
    const [first, ...rest] = spots;
    const at = [first[2], labels.length ? `(${[...new Set(labels)].join("; ")})` : "", rest.length ? `[also ${rest.map((spot) => `${spot[1]}:${spot[2]}`).join(", ")}]` : ""];
    addDiagnostic(groups, rows[start], first[1], at.filter(Boolean).join(" "));
    for (const note of notes) groups.get(rows[start]).notes.add(note);
    lossy = true;
  }
  if (!groups.size) return null;
  return { text: [...renderGroups(groups), ...other].join("\n"), lossy };
}

export function filterLint(text) {
  if (/^\s*(?:-->|:::) .+:\d+:\d+\s*$/m.test(text)) {
    const blocks = filterBlocks(text);
    if (blocks) return { kind: "diagnostics", ...blocks };
  }
  for (const [kind, filter] of [["tsc", filterTsc], ["eslint", filterEslint], ["ruff", filterRuffConcise]]) {
    const result = filter(text);
    if (result) return { kind, ...result };
  }
  return null;
}

const BY_KIND = { "git-status": filterGitStatus, "git-log": filterGitLog, grep: filterGrep, find: filterFind, tree: filterTree, ls: filterLs };
const SHELL_TOOL = /^(?:bash|shell|powershell|terminal|run_command|run_terminal_cmd|execute_command|exec_command|shell_command)$/i;

// Picks a filter from the tool and its command. Returns { kind, text, lossy, keepAll } or null when nothing applies.
export function filterCliOutput(text, { toolName = "", command = "" } = {}) {
  if (typeof text !== "string" || text.length < MIN_CHARS || DIFF.test(text)) return null;
  const clean = text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
  let result = null;
  if (/^(?:grep|grep_search)$/i.test(toolName)) {
    const grep = filterGrep(clean);
    if (grep) result = { kind: "grep", ...grep };
  } else if (SHELL_TOOL.test(toolName) && command) {
    const simple = simpleCommand(command);
    const kind = commandKind(simple);
    if (kind) {
      const filtered = BY_KIND[kind](clean, simple);
      if (filtered) result = { kind, ...filtered };
    } else if (LINT_RUNNERS.test(command) && !FILE_PRINTERS.test(String(command).trim())) {
      result = filterLint(clean);
      // Every error location must survive, so grouped diagnostics are not size-capped afterwards.
      if (result) result.keepAll = true;
    }
  }
  return result && result.text.length < clean.length ? result : null;
}
