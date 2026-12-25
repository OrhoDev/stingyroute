import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  filterCliOutput,
  filterEslint,
  filterFind,
  filterGitLog,
  filterGitStatus,
  filterGrep,
  filterLint,
  filterLs,
  filterTree,
  filterTsc,
  simpleCommand,
} from "../src/cli-filters.js";
import { handleHookEvent, printHookConfig } from "../src/hook.js";
import { observeRead } from "../src/reread.js";

const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));

const FIXTURES = {
  "git status": [
    "On branch feat/x",
    "Your branch is up to date with 'origin/feat/x'.",
    "",
    "Changes to be committed:",
    '  (use "git restore --staged <file>..." to unstage)',
    ...range(12, (i) => `\tmodified:   src/adapters/file${i}.js`),
    "\trenamed:    old.js -> new.js",
    "",
    "Changes not staged for commit:",
    '  (use "git add <file>..." to update what will be committed)',
    '  (use "git restore <file>..." to discard changes in working directory)',
    ...range(10, (i) => `\tdeleted:    test/fixtures/case${i}.json`),
    "",
    "Untracked files:",
    '  (use "git add <file>..." to include in what will be committed)',
    ...range(15, (i) => `\tscripts/tmp/out${i}.log`),
    "",
  ].join("\n"),
  "git log": range(15, (i) => [
    `commit ${String(i).padStart(2, "0")}${"a".repeat(38)}${i === 0 ? " (HEAD -> main)" : ""}`,
    "Author: Dev Person <dev@example.com>",
    "Date:   Thu Dec 24 10:00:00 2026 +0100",
    "",
    `    Fix thing number ${i}`,
    "",
    `    A longer explanation of change ${i} that most turns never need.`,
    "",
  ].join("\n")).join("\n"),
  grep: range(4, (f) => range(12, (i) => [
    `src/module/very/deep/file${f}.js-${i * 10 + 1}-  });`,
    `src/module/very/deep/file${f}.js:${i * 10 + 2}:  const value = loadConfig(${i});`,
    `src/module/very/deep/file${f}.js-${i * 10 + 3}-  return value;`,
    "--",
  ].join("\n")).join("\n")).join("\n"),
  find: range(6, (d) => range(15, (i) => `./src/components/widgets/group${d}/item${i}.tsx`).join("\n")).join("\n"),
  tree: [".", ...range(5, (d) => [`├── dir${d}`, ...range(10, (i) => `│   ${i === 9 ? "└" : "├"}── file${i}.js`)].join("\n")), "└── README.md", "", "5 directories, 51 files"].join("\n"),
  "ls -la": ["total 96", "drwxr-xr-x  5 dev staff  160 Dec 24 10:00 .", "drwxr-xr-x  9 dev staff  288 Dec 24 10:00 ..", "drwxr-xr-x  3 dev staff   96 Dec 24 10:00 src", "-rwxr-xr-x  1 dev staff  512 Dec 24 10:00 run.sh", ...range(20, (i) => `-rw-r--r--  1 dev staff 1024 Dec 24 10:00 file${i}.js`)].join("\n"),
  eslint: [...range(5, (f) => [`/repo/src/file${f}.js`, ...range(8, (i) => `  ${i + 1}:5  error  'x' is assigned a value but never used  no-unused-vars`), ""].join("\n")), "✖ 40 problems (40 errors, 0 warnings)"].join("\n"),
  tsc: [...range(30, (i) => `src/file${i % 3}.ts(${i + 1},7): error TS2322: Type 'string' is not assignable to type 'number'.`), "Found 30 errors."].join("\n"),
  ruff: range(10, (i) => ["F401 [*] `os` imported but unused", ` --> pkg/mod${i}.py:1:8`, "  |", "1 | import os", "  |        ^^", "2 |", "  |", "help: Remove unused import: `os`", ""].join("\n")).join("\n"),
  clippy: ["    Checking demo v0.1.0", ...range(8, (i) => ["warning: redundant clone", `  --> src/m${i}.rs:${i + 3}:18`, "   |", `${i + 3} |     let a = name.clone();`, "   |                 ^^^^^^^^ help: remove this", "   |", "   = help: for further information visit https://rust-lang.github.io/rust-clippy/#redundant_clone", ""].join("\n")), "warning: `demo` generated 8 warnings"].join("\n"),
};

const COMMANDS = {
  "git status": "git status", "git log": "git log -15", grep: "grep -rn -C1 loadConfig src", find: "find ./src -type f", tree: "tree",
  "ls -la": "ls -la", eslint: "npx eslint .", tsc: "npx tsc --noEmit", ruff: "ruff check .", clippy: "cargo clippy",
};

const run = (name) => filterCliOutput(FIXTURES[name], { toolName: "Bash", command: COMMANDS[name] });
const bigFile = (tag) => range(100, (i) => `const ${tag}${i} = "line number ${i}";`).join("\n");

describe("cli filters", () => {
  it("shrinks every fixture deterministically", (t) => {
    for (const name of Object.keys(FIXTURES)) {
      const first = run(name);
      assert.ok(first, name);
      assert.deepEqual(run(name), first);
      assert.ok(first.text.length < FIXTURES[name].length, name);
      t.diagnostic(`${name}: ${Math.ceil(FIXTURES[name].length / 3)} -> ${Math.ceil(first.text.length / 3)} est. tokens`);
    }
  });

  it("keeps the branch and every file in git status", () => {
    const out = filterGitStatus(FIXTURES["git status"]).text;
    assert.match(out, /^On branch feat\/x\n/);
    assert.match(out, /Changes to be committed \(13\):\n {2}modified src\/adapters\/: file0\.js, file1\.js/);
    assert.match(out, /renamed: old\.js -> new\.js/);
    assert.match(out, /deleted test\/fixtures\/: case0\.json.*case9\.json/);
    assert.match(out, /Untracked files \(15\):\n {2}scripts\/tmp\/: out0\.log/);
    assert.doesNotMatch(out, /use "git/);
  });

  it("keeps lines git status does not recognize", () => {
    const out = filterGitStatus("On branch a\nYou are currently rebasing.\nnothing to commit, working tree clean").text;
    assert.match(out, /You are currently rebasing\./);
    assert.match(out, /working tree clean/);
    assert.equal(filterGitStatus("## main...origin/main\n M a.js"), null);
  });

  it("summarizes git log and keeps stat lines", () => {
    const result = filterGitLog(FIXTURES["git log"]);
    assert.match(result.text, /^00aaaaaaa 2026 Dec 24 Dev Person: \(HEAD -> main\) Fix thing number 0\n/);
    assert.equal(result.text.split("\n").length, 15);
    assert.equal(result.lossy, true);
    const stat = filterGitLog(`commit ${"b".repeat(40)}\nAuthor: A <a@b.c>\nDate:   Thu Dec 24 10:00:00 2026 +0100\n\n    Subject\n\n src/a.js | 2 +-\n`);
    assert.match(stat.text, /Subject\n src\/a\.js \| 2 \+-/);
    assert.equal(stat.lossy, false);
  });

  it("groups grep matches by file and caps repeated context", () => {
    const result = filterGrep(FIXTURES.grep);
    assert.equal(result.lossy, true);
    assert.equal(result.text.match(/\(12 matches\)/g).length, 4);
    for (let i = 0; i < 12; i += 1) assert.ok(result.text.includes(`  ${i * 10 + 2}: const value = loadConfig(${i});`));
    assert.equal(result.text.match(/return value;/g).length, 3);
    assert.match(result.text, /context lines omitted/);
  });

  it("lists every line number for identical grep matches, including Windows paths", () => {
    const out = filterGrep(range(20, (i) => `C:\\repo\\a-b.js:${i + 1}:import fs from "node:fs";`).join("\n")).text;
    assert.match(out, /^C:\\repo\\a-b\.js \(20 matches\)\n {2}1: import fs from "node:fs"; {2}\[same text at lines 2,3,/);
    assert.match(out, /,20\]$/);
    assert.equal(filterGrep("no line numbers here\nnor here"), null);
  });

  it("groups find output by directory and only counts noise directories not asked for", () => {
    const result = filterFind(FIXTURES.find);
    assert.equal(result.lossy, false);
    assert.equal(result.text.split("\n").length, 6);
    const noisy = `${FIXTURES.find}\n./node_modules/a/index.js\n./node_modules/b/index.js`;
    assert.match(filterFind(noisy, "find .").text, /\.\/node_modules\/: \[2 entries omitted\]/);
    assert.match(filterFind(noisy, "find . ./node_modules").text, /node_modules\/a\/: index\.js/);
  });

  it("turns tree art into indentation", () => {
    const out = filterTree(FIXTURES.tree).text;
    assert.doesNotMatch(out, /[│├└]/);
    assert.match(out, /^\.\n {2}dir0\/\n {4}file0\.js, file1\.js/);
    assert.match(out, /README\.md\n5 directories, 51 files$/);
  });

  it("compacts ls -l and ls -R but keeps time-sorted listings", () => {
    const out = filterLs(FIXTURES["ls -la"], "ls -la").text;
    assert.match(out, /dirs: src\//);
    assert.match(out, /run\.sh\* \(512\)/);
    assert.match(out, /file19\.js \(1024\)/);
    assert.equal(filterLs(FIXTURES["ls -la"], "ls -lat"), null);
    assert.equal(filterLs("a:\nx\ny\n\nb:\nz", "ls -R").text, "a:\n  files: x, y\nb:\n  files: z");
  });

  it("keeps every eslint location", () => {
    const out = filterEslint(FIXTURES.eslint).text;
    assert.match(out, /\/repo\/src\/file4\.js\n {2}error no-unused-vars 'x'.*@ 1:5, 2:5, 3:5, 4:5, 5:5, 6:5, 7:5, 8:5/);
    assert.match(out, /✖ 40 problems/);
  });

  it("keeps every tsc location, elaboration lines, and drops only code frames", () => {
    const out = filterTsc(FIXTURES.tsc).text;
    for (let i = 0; i < 30; i += 1) assert.ok(out.includes(`${i + 1}:7`));
    assert.match(out, /TS2322: Type 'string'.*\(30\)/);
    const pretty = filterTsc("a.ts:2:3 - error TS2345: Bad argument.\n  Type 'A' is missing 'b'.\n\n2 foo(a);\n  ~\n\nFound 1 error.");
    assert.match(pretty.text, /Type 'A' is missing 'b'\./);
    assert.doesNotMatch(pretty.text, /foo\(a\)/);
    assert.match(pretty.text, /a\.ts: 2:3/);
    assert.equal(pretty.lossy, true);
  });

  it("groups ruff full and concise output by rule", () => {
    const full = filterLint(FIXTURES.ruff).text;
    assert.match(full, /F401 \[\*\] `os` imported but unused \(10\)/);
    assert.match(full, /pkg\/mod9\.py: 1:8/);
    const concise = filterLint("a.py:1:1: E501 Line too long\na.py:4:1: E501 Line too long\nFound 2 errors.").text;
    assert.equal(concise, "E501 Line too long (2)\n  a.py: 1:1, 4:1\nFound 2 errors.");
  });

  it("groups clippy warnings and keeps type labels on rustc errors", () => {
    const clippy = filterLint(FIXTURES.clippy).text;
    assert.match(clippy, /warning: redundant clone \(8\)/);
    assert.match(clippy, /src\/m7\.rs: 10:18/);
    assert.match(clippy, /generated 8 warnings/);
    const error = filterLint("error[E0308]: mismatched types\n --> src/a.rs:4:5\n  |\n4 |     \"x\"\n  |     ^^^ expected `i32`, found `&str`\n\nerror: aborting").text;
    assert.match(error, /src\/a\.rs: 4:5 \(expected `i32`, found `&str`\)/);
    assert.match(error, /error: aborting/);
  });

  it("only filters commands whose output it can identify", () => {
    assert.equal(simpleCommand("cd /repo && git status 2>&1 | head -50"), "git status");
    assert.equal(simpleCommand('rg "a|b" src'), 'rg "a|b" src');
    assert.equal(simpleCommand("git status; cat a"), null);
    for (const command of ["cat eslint.log", "git status && cat notes", "node script.js"]) {
      assert.equal(filterCliOutput(FIXTURES.eslint, { toolName: "Bash", command }), null, command);
    }
    assert.equal(filterCliOutput(FIXTURES.eslint, { toolName: "Read" }), null);
  });

  it("leaves unified diffs alone", () => {
    const diff = `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1,3 +1,3 @@\n${"+line\n".repeat(200)}`;
    for (const command of ["git log -p", "git diff", "npm run lint", "grep -rn x ."]) {
      assert.equal(filterCliOutput(diff, { toolName: "Bash", command }), null, command);
    }
  });
});

describe("hook filtering and unchanged re-reads", () => {
  let home;
  let config;
  let transcript;
  let previousHome;

  before(() => {
    previousHome = process.env.STINGYROUTE_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-filters-"));
    process.env.STINGYROUTE_HOME = home;
    config = { settings: { singleToolMaxChars: 12000 }, runtime: { blobSpilloverDir: path.join(home, "blobs") } };
    transcript = path.join(home, "transcript.jsonl");
    fs.writeFileSync(transcript, '{"type":"user"}\n');
  });

  after(() => {
    if (previousHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const hook = (payload, extra = {}) => handleHookEvent({ target: "claude", event: "post-tool", payload, config, persistMetrics: false, ...extra }).stdout.hookSpecificOutput?.updatedToolOutput;

  const read = (session, content, { file = "/repo/a.js", offset, ...more } = {}) => hook({
    session_id: session,
    transcript_path: transcript,
    tool_name: "Read",
    tool_input: { file_path: file, offset },
    tool_response: { type: "text", file: { filePath: file, content, numLines: content.split("\n").length, startLine: offset || 1, totalLines: 400 } },
    ...more,
  });

  it("filters Bash stdout and stderr, keeping the response shape and a recoverable copy", () => {
    const out = hook({ tool_name: "Bash", tool_input: { command: "git log -15" }, tool_response: { stdout: FIXTURES["git log"], stderr: "", interrupted: false, isImage: false } });
    assert.equal(out.interrupted, false);
    assert.equal(out.isImage, false);
    const id = /full raw output saved: blob:([0-9a-f]{16})/.exec(out.stdout)[1];
    assert.equal(fs.readFileSync(path.join(home, "blobs", `${id}.txt`), "utf8"), FIXTURES["git log"]);
    const lint = hook({ tool_name: "Bash", tool_input: { command: "cargo clippy" }, tool_response: { stdout: "", stderr: FIXTURES.clippy } });
    assert.match(lint.stderr, /redundant clone \(8\)/);
  });

  it("does not size-cap grouped diagnostics", () => {
    const many = range(2000, (i) => `src/a.ts(${i + 1},1): error TS1005: ';' expected.`).join("\n");
    const out = hook({ tool_name: "Bash", tool_input: { command: "tsc" }, tool_response: { stdout: many, stderr: "" } });
    assert.ok(out.stdout.length > 12000);
    assert.match(out.stdout, /2000:1$/);
    assert.doesNotMatch(out.stdout, /truncated/);
  });

  it("redacts secrets in filtered output and in its blob", () => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz";
    const out = hook({ tool_name: "Bash", tool_input: { command: "git log" }, tool_response: { stdout: `${FIXTURES["git log"]}\n    token ${secret}\n`, stderr: "" } });
    assert.equal(out.stdout.includes(secret), false);
    for (const name of fs.readdirSync(path.join(home, "blobs"))) assert.equal(fs.readFileSync(path.join(home, "blobs", name), "utf8").includes(secret), false);
  });

  it("filters Claude Grep content and Copilot shell output", () => {
    const grep = hook({ tool_name: "Grep", tool_input: { pattern: "loadConfig" }, tool_response: { mode: "content", numFiles: 4, content: FIXTURES.grep } });
    assert.equal(grep.numFiles, 4);
    assert.match(grep.content, /\(12 matches\)/);
    const copilot = handleHookEvent({
      target: "copilot",
      event: "post-tool",
      payload: { toolName: "bash", toolArgs: JSON.stringify({ command: "git status" }), toolResult: { textResultForLlm: FIXTURES["git status"] } },
      config,
      persistMetrics: false,
    });
    assert.match(copilot.stdout.modifiedResult.textResultForLlm, /Untracked files \(15\)/);
  });

  it("can be switched off", () => {
    const off = { ...config, settings: { ...config.settings, cliFilters: false, rereadReferences: false } };
    const payload = { tool_name: "Bash", tool_input: { command: "git status" }, tool_response: { stdout: FIXTURES["git status"], stderr: "" } };
    assert.equal(hook(payload, { config: off }), undefined);
    const file = bigFile("off");
    const readPayload = { session_id: "off", transcript_path: transcript, tool_name: "Read", tool_input: {}, tool_response: { type: "text", file: { filePath: "/o", content: file } } };
    assert.equal(hook(readPayload, { config: off }), undefined);
    assert.equal(hook(readPayload, { config: off }), undefined);
  });

  it("references an unchanged re-read once, then returns the full file again", () => {
    const content = bigFile("a");
    assert.equal(read("s1", content), undefined);
    const second = read("s1", content);
    assert.match(second.file.content, /^\[StingyRoute: \/repo\/a\.js is unchanged since your earlier Read.*lines 1-100/);
    assert.equal(second.file.numLines, 1);
    assert.equal(second.file.totalLines, 400);
    assert.equal(second.type, "text");
    assert.equal(read("s1", content), undefined);
    assert.ok(read("s1", content));
  });

  it("misses when the file, range, session, or subagent differs", () => {
    const content = bigFile("b");
    assert.equal(read("s2", content), undefined);
    assert.equal(read("s2", `${content}\nchanged`), undefined);
    assert.equal(read("s2", content), undefined);
    assert.equal(read("s2", content, { offset: 50 }), undefined);
    assert.equal(read("s2", content, { file: "/repo/other.js" }), undefined);
    assert.equal(read("s3", content), undefined);
    assert.equal(read("s2", content, { agent_id: "sub-1" }), undefined);
  });

  it("leaves small files and reads without a session or transcript alone", () => {
    for (const [session, content, more] of [["s4", "small\n".repeat(20)], ["", bigFile("c")], ["s4", bigFile("d"), { transcript_path: undefined }]]) {
      assert.equal(read(session, content, more), undefined);
      assert.equal(read(session, content, more), undefined);
    }
  });

  it("forgets reads after compaction, from the transcript or the PreCompact hook", () => {
    const content = bigFile("e");
    assert.equal(read("s5", content), undefined);
    fs.appendFileSync(transcript, '{"type":"system","subtype":"compact_boundary"}\n');
    assert.equal(read("s5", content), undefined);
    assert.ok(read("s5", content));

    assert.equal(read("s6", content), undefined);
    assert.equal(read("s6", content, { agent_id: "sub-2" }), undefined);
    handleHookEvent({ target: "claude", event: "pre-compact", payload: { session_id: "s6" }, config, persistMetrics: false });
    assert.equal(read("s6", content), undefined);
    assert.equal(read("s6", content, { agent_id: "sub-2" }), undefined);
    assert.match(printHookConfig("claude"), /PreCompact[\s\S]*pre-compact/);
  });

  it("returns the full file when tracking state is damaged", () => {
    const state = path.join(home, "hook-reads.json");
    fs.writeFileSync(state, "{broken");
    assert.equal(read("s7", bigFile("f")), undefined);
    fs.rmSync(state);
  });

  it("stores hashes only and expires old entries", () => {
    const state = fs.existsSync(path.join(home, "hook-reads.json")) ? fs.readFileSync(path.join(home, "hook-reads.json"), "utf8") : "";
    assert.doesNotMatch(state, /line number|repo/);
    const target = { session: "s", scope: "x", key: "k", hash: "h", transcript, filePath: "/a", startLine: 1, numLines: 1 };
    const first = observeRead([], target, 0);
    assert.equal(observeRead(first.entries, target, 25 * 60 * 60 * 1000).reference, null);
  });
});
