// The key warning, "was it tried out", and safety copies, through the same hook calls that Claude Code makes.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { answerHook, handleHookEvent } from "../src/hook.js";
import { DEFAULT_SETTINGS } from "../src/config.js";
import { exposedSecret, secretIn } from "../src/secret-guard.js";
import { checkOf } from "../src/checked.js";
import { register } from "../hooks/module.js";
import { findProject, lastChange, listCopies, putBack } from "../src/undo.js";

// Built from parts, so that no scanner takes this file for a leak.
const mix = "q7Rk2mZp9Xv4Tn8Bw3Ls6Hd1";
const STRIPE = ["sk", "live", mix].join("_");
const OPENAI = `sk-proj-${mix}${mix}`;
const jwt = (role) => ["eyJhbGciOiJIUzI1NiJ9", Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url"), `${mix}${mix}`].join(".");

let dir;
let root;
let saved;
const hook = (event, payload, settings = { explainFirst: true }, target = "claude") =>
  handleHookEvent({ target, event, persistMetrics: false, config: { settings: { ...DEFAULT_SETTINGS, ...settings } }, payload: { session_id: "s", prompt_id: "p1", cwd: root, permission_mode: "default", ...payload } }).stdout;
const pre = (tool_name, tool_input, extra) => hook("pre-tool", { tool_name, tool_input, ...extra });
const post = (tool_name, tool_input, tool_response = {}, extra) => hook("post-tool", { tool_name, tool_input, tool_response, ...extra });
const stop = async (extra) => (await answerHook({ target: "claude", event: "stop", persistMetrics: false, config: { settings: { ...DEFAULT_SETTINGS, explainFirst: true } }, payload: { session_id: "s", prompt_id: "p1", cwd: root, permission_mode: "default", ...extra } })).stdout?.systemMessage || "";
const file = (name) => path.join(root, name);
const decision = (out) => out.hookSpecificOutput?.permissionDecision;
const reason = (out) => out.hookSpecificOutput?.permissionDecisionReason || "";

beforeEach(() => {
  // Not under the temporary folder's own name for private files: the project must count as the user's.
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-net-"));
  root = path.join(dir, "shop");
  saved = { home: process.env.STINGYROUTE_HOME, project: process.env.CLAUDE_PROJECT_DIR };
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
  delete process.env.CLAUDE_PROJECT_DIR;
  fs.mkdirSync(file("src"), { recursive: true });
  fs.writeFileSync(file("src/app.js"), "one");
});
afterEach(() => {
  for (const [name, value] of [["STINGYROUTE_HOME", saved.home], ["CLAUDE_PROJECT_DIR", saved.project]]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("secret keys", () => {
  it("knows real keys from examples and public keys", () => {
    for (const text of [STRIPE, OPENAI, `sk-ant-api03-${mix}`, jwt("service_role"), `postgres://admin:${mix}@db.shop.com/x`, `postgresql://postgres:${mix}@db.abcd.supabase.co:5432/postgres`]) assert.ok(secretIn(`const k = "${text}"`), text.slice(0, 10));
    for (const text of ["sk-your-key-here-your-key-here-your-key", ["sk", "live", "x".repeat(24)].join("_"), ["pk", "live", mix].join("_"), ["sk", "test", mix].join("_"), jwt("anon"), "postgres://user:password@localhost/x", "process.env.OPENAI_API_KEY", `AIza${mix}${mix}`.slice(0, 39)]) assert.equal(secretIn(`const k = "${text}"`), "", text);
  });
  it("allows keys in .env, but not under names that visitors get", () => {
    assert.equal(exposedSecret(".env.local", `STRIPE_SECRET_KEY=${STRIPE}`), null);
    assert.equal(exposedSecret(".env", `NEXT_PUBLIC_URL=x\nVITE_STRIPE=${STRIPE}`).name, "VITE_STRIPE");
    assert.ok(exposedSecret(".env.example", `STRIPE_SECRET_KEY=${STRIPE}`));
  });
  it("tells Claude first, asks the user the second time, and never repeats the key", () => {
    const input = { file_path: file("src/pay.js"), content: `const key = "${STRIPE}";` };
    const first = pre("Write", input);
    assert.equal(decision(first), "deny");
    assert.match(reason(first), /live Stripe key[\s\S]*src\/pay\.js[\s\S]*\.env/);
    const second = pre("Write", input);
    assert.equal(decision(second), "ask");
    assert.match(reason(second), /The safe answer is No/);
    assert.ok(!JSON.stringify([first, second]).includes(mix));
    for (const name of fs.readdirSync(process.env.STINGYROUTE_HOME)) if (name.endsWith(".json")) assert.ok(!fs.readFileSync(path.join(process.env.STINGYROUTE_HOME, name), "utf8").includes(mix), name);
  });
  it("notices a key written by a command and by a Codex patch", () => {
    assert.equal(decision(pre("Bash", { command: `echo 'const k="${STRIPE}"' > src/pay.js` })), "deny");
    const patch = { command: `*** Begin Patch\n*** Add File: src/pay.js\n+const k = "${OPENAI}";\n*** End Patch` };
    assert.match(JSON.stringify(hook("pre-tool", { tool_name: "apply_patch", tool_input: patch, turn_id: "t" }, undefined, "codex")), /OpenAI key/);
  });
  it("stops git from saving a .env with keys, unless git ignores it", (t) => {
    if (spawnSync("git", ["init", "-q", root]).status !== 0) return t.skip("no git");
    fs.writeFileSync(file(".env"), `STRIPE=${STRIPE}\n`);
    assert.match(reason(pre("Bash", { command: "git add . && git commit -m x" })), /\.env holds a live Stripe key[\s\S]*\.gitignore/);
    fs.writeFileSync(file(".gitignore"), ".env\n");
    assert.doesNotMatch(reason(pre("Bash", { command: "git add -A" })), /Stripe/);
  });
  it("does nothing while explain first is off", () => {
    assert.deepEqual(hook("pre-tool", { tool_name: "Write", tool_input: { file_path: file("a.js"), content: STRIPE } }, { explainFirst: false }), {});
    assert.equal(fs.existsSync(path.join(process.env.STINGYROUTE_HOME, "undo")), false);
  });
});

describe("was it tried out", () => {
  const edit = () => post("Edit", { file_path: file("src/app.js"), new_string: "x" });
  it("says so when nothing was run after the last change", async () => {
    assert.equal(await stop(), "");
    post("Bash", { command: "npm test" }, { stdout: "ok" });
    edit();
    assert.match(await stop(), /1 file changed\. NOT TESTED/);
  });
  it("names the check that ran, and a failed one, even behind a pipe", async () => {
    edit();
    post("Bash", { command: "npm test" }, { stdout: "12 passed, 0 failed" });
    assert.match(await stop(), /Tried out after the last change: tests \(npm test\)/);
    post("Bash", { command: "npm test | tail -5" }, { stdout: "2 failed, 10 passed" });
    assert.match(await stop(), /FAILED: tests/);
    post("Bash", { command: "npm test" }, { stdout: "all fine" });
    hook("tool-failed", { tool_name: "Bash", tool_input: { command: "npm run build" }, error: "Exit code 1" });
    assert.match(await stop(), /FAILED: build/);
    edit();
    assert.match(await stop(), /NOT TESTED/);
  });
  it("stays quiet for notes, other requests, background work and runs without a user", async () => {
    post("Write", { file_path: file("README.md"), content: "x" });
    assert.equal(await stop(), "");
    edit();
    assert.equal(await stop({ prompt_id: "p2" }), "");
    assert.equal(await stop({ background_tasks: [{ id: "1" }] }), "");
  });
  it("notices what a command changed when Claude Code does not say so", async () => {
    const run = (command, change = () => {}) => { pre("Bash", { command }); change(); post("Bash", { command }, { stdout: "", stderr: "" }); };
    const write = (name, text = String(Math.random())) => () => fs.writeFileSync(file(name), text);
    run("ls");
    assert.equal(await stop(), "");
    run("npm run gen", write("generated.js"));
    assert.match(await stop(), /1 file changed\. NOT TESTED[\s\S]*Undo that/);
    run("npm test");
    assert.match(await stop(), /1 file changed\. Tried out after the last change: tests/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    run("npm run gen", write("src/app.js", "two"));
    assert.match(await stop(), /2 files changed\. NOT TESTED/, "a change after the tests was not tested");
  });
  it("does not let a script vouch for the change it made", async () => {
    pre("Bash", { command: "node gen.js" });
    fs.rmSync(file("src/app.js"));
    post("Bash", { command: "node gen.js" }, { stdout: "" });
    assert.match(await stop(), /1 file changed\. NOT TESTED/);
  });
  it("does not take other commands for a check", async () => {
    for (const command of ["ls test", "npm install", "git commit -m 'npm test'", "cat jest.config.js", "npm i -D vitest", "python - <<'EOF'\nprint(1)\nEOF", "node -e 'x'", "npm run build-docs", "grep -r pytest .", "node --version", "echo done"]) assert.equal(checkOf("Bash", { command }), null, command);
    for (const command of ["npm t", "npx vitest run", "python -m pytest -q", "npx tsc --noEmit", "cd a && node app.js", "CI=1 npm run test -- --run", "./node_modules/.bin/jest", "node --test", "npm run build 2>&1 | tail", "bash -c \"npm test\"", "curl -s http://localhost:3000"]) assert.ok(checkOf("Bash", { command }), command);
  });
});

describe("safety copies", () => {
  it("copies before the first change and takes a deleted folder back", () => {
    pre("Read", { file_path: file("src/app.js") });
    assert.equal(findProject(root), null);
    pre("Bash", { command: "rm -rf src" });
    fs.rmSync(file("src"), { recursive: true });
    assert.equal(findProject(file("src/deep")), root);
    putBack(root, lastChange(root).copy.id);
    assert.equal(fs.readFileSync(file("src/app.js"), "utf8"), "one");
  });
  it("uses the project folder, one copy a request", () => {
    process.env.CLAUDE_PROJECT_DIR = root;
    pre("Bash", { command: "rm -rf a" }, { cwd: file("src") });
    fs.writeFileSync(file("src/app.js"), "two");
    pre("Bash", { command: "rm -rf b" });
    assert.equal(listCopies(root).length, 1);
    pre("Bash", { command: "rm -rf c" }, { prompt_id: "p2" });
    assert.equal(listCopies(root).length, 2);
  });
  it("puts files back from Claude Code's own question, and only after that answer", async () => {
    let run;
    register((event, ...rest) => { if (event === "tool.call") run ??= rest.at(-1); return { catch() {} }; });
    pre("Bash", { command: "rm -rf src" });
    fs.rmSync(file("src"), { recursive: true });
    const undo = (answer) => run({
      plugin: { root: path.resolve(".") },
      session: { root: async () => root, cwd: async () => root, id: async () => "s" },
      process: { run: async ([, ...args], { stdin }) => {
        const out = spawnSync(process.execPath, args, { input: stdin, encoding: "utf8" });
        assert.equal(out.status, 0, out.stderr);
        return { stdout: out.stdout, stderr: out.stderr, exitCode: out.status };
      } },
      ui: { ask: async (question) => { assert.match(question, /src\/app\.js[\s\S]*Put it back\?/); if (answer === null) throw new Error("dismissed"); return answer; } },
    }, { tool: "mcp__plugin_stingyroute_stingyroute__undo_change" }, () => assert.fail("must not reach the server"));
    for (const answer of [null, "Stop", "put it back later"]) {
      assert.match((await undo(answer)).deny, /[Nn]othing was put back/);
      assert.equal(fs.existsSync(file("src/app.js")), false);
    }
    assert.match((await undo("Put it back")).result, /1 put back/);
    assert.equal(fs.readFileSync(file("src/app.js"), "utf8"), "one");
  });
});
