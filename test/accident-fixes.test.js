// Database connectors, false alarms on harmless commands, and two calls that take turns.
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeCall, holdBack, riskOf, shellWrites } from "../src/explain-first.js";
import { DEFAULT_SETTINGS } from "../src/config.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-accident-fixes-"));
process.env.STINGYROUTE_HOME = home;
const { handleHookEvent } = await import("../src/hook.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const agreed = [{ session: "s", prompt: "p", title: "A button", files: [], refused: 0, at: 1000 }];
const connector = (tool, input) => beforeCall(agreed, { session: "s", prompt: "p", tool, input, cwd: "/work", now: 2000 }).verdict;

describe("database connectors", () => {
  const RISKY = [
    ["mcp__supabase__execute_sql", { query: "drop table if exists public.orders cascade" }],
    ["mcp__supabase__apply_migration", { name: "clean", query: "-- tidy up\nBEGIN;\nALTER TABLE users DROP COLUMN email;\nCOMMIT;" }],
    ["mcp__claude_ai_Neon__run_sql", { params: { sql: "TRUNCATE orders", projectId: "x" } }],
    ["mcp__neon__run_sql_transaction", { sqlStatements: ["SELECT 1", "DELETE FROM customers"] }],
    ["mcp__postgres__query", { sql: "/* cleanup */ DELETE FROM public.\"Orders\" ;" }],
    ["mcp__mysql__run", { statement: "UPDATE users SET plan = 'free'" }],
    ["mcp__db__execute", { sql: "DROP DATABASE shop" }],
    ["mcp__neon__delete_project", { projectId: "x" }],
    ["mcp__supabase__delete_branch", { branch_id: "x" }],
    ["mcp__MongoDB__drop-collection", { database: "shop", collection: "orders" }],
    ["mcp__MongoDB__delete-many", { database: "shop", collection: "orders", filter: {} }],
    ["mcp__cloud__deleteDatabase", { id: "x" }],
  ];
  const FINE = [
    ["mcp__supabase__execute_sql", { query: "select * from orders where note = 'drop table orders;'" }],
    ["mcp__supabase__execute_sql", { query: "DELETE FROM orders WHERE id = 4" }],
    ["mcp__supabase__execute_sql", { query: "UPDATE users SET plan = 'pro' WHERE id = 4" }],
    ["mcp__supabase__apply_migration", { name: "add", query: "ALTER TABLE users ADD COLUMN phone text;" }],
    ["mcp__supabase__search_docs", { query: "drop table if exists syntax" }],
    ["mcp__supabase__list_projects", {}],
    ["mcp__neon__describe_table_schema", { tableName: "orders" }],
    ["mcp__MongoDB__delete-many", { database: "shop", collection: "orders", filter: { id: 4 } }],
    ["mcp__github__create_issue", { title: "x", body: "DROP TABLE orders; is what broke it" }],
    ["mcp__slack__delete_message", { id: "x" }],
    ["mcp__db__query", { sql: "" }],
  ];
  it("asks before one deletes a table, its rows or a whole project", () => {
    assert.deepEqual(RISKY.filter(([tool, input]) => connector(tool, input)?.decision !== "ask"), []);
    assert.match(connector(...RISKY[0]).reason, /Hard to undo.*\n\n.*drop table/s);
  });
  it("leaves reading, searching and small changes alone", () => {
    assert.deepEqual(FINE.filter(([tool, input]) => connector(tool, input)), []);
  });
  it("holds one back in Codex until the user has agreed to something that is hard to undo", () => {
    const hold = (entry, [tool, input]) => holdBack([{ ...agreed[0], ...entry }], { session: "s", prompt: "p", tool, input, cwd: "/work", now: 2000 }).reason;
    assert.match(hold({}, RISKY[0]), /hard to undo/);
    assert.equal(hold({ hard: true }, RISKY[0]), "");
    assert.equal(hold({}, FINE[0]), "");
  });
});

describe("harmless commands", () => {
  it("does not ask about clearing a build or looking for a word", () => {
    const fine = ["rm -rf .next && npm run dev", "npm run clean; rm -rf dist build 2>/dev/null; npm run build", "rm -rf node_modules && npm install", "grep -rn \"DELETE FROM users;\" src | head -5", "rg 'DROP TABLE|TRUNCATE TABLE' migrations", "git log --oneline | grep 'git reset --hard'", "git commit -m 'Explain git push --force'", "echo 'never run rm -rf src'"];
    assert.deepEqual(fine.filter((command) => riskOf(command)), []);
    assert.equal(shellWrites("rm -rf .next && npm run dev", "/work"), false);
  });
  it("still asks when the danger is next to something harmless, inside it, or is handed on", () => {
    const risky = [
      "rm -rf dist && rm -rf src", "cd app && rm -rf dist ../data", "rm -rf dist src && npm run build", "rm -rf dist $(cat list)", "rm -rf \"dist\" 'my work'",
      "grep -l old src/* | xargs rm -rf", "grep -q x a.txt && git reset --hard", "echo 'DROP TABLE orders;' | psql", "echo 'DROP TABLE orders;' | cat | psql",
      "echo \"$(rm -rf src)\"", "echo `rm -rf src`", "{ true; echo 'DROP TABLE orders;'; } | psql", "for t in a; do true; echo 'DROP TABLE a;'; done | psql", "echo 'rm -rf src' > x.sh && bash x.sh",
      "echo hi # don't\nrm -rf src # don't", "rg foo C:\\src\\; Remove-Item src -Recurse", "bash -c \"rm -rf dist; rm -rf src\"", "ssh web 'rm -rf dist; rm -rf /var/www'", "echo ok & git clean -fd", "psql -c 'DROP TABLE a' | grep DROP",
      "cat <<EOF | psql\nDROP TABLE orders;\nEOF", "grep 'it' a || rm -rf src",
    ];
    assert.deepEqual(risky.filter((command) => !riskOf(command)), []);
  });
});

// Real output of "npm test" with Node's own test runner: only the times differ between runs.
describe("the same command again, with other times in its output", () => {
  const hook = (event, payload) => handleHookEvent({ target: "claude", event, payload: { cwd: home, ...payload }, config: { settings: { ...DEFAULT_SETTINGS } }, persistMetrics: false });
  const run = (session, output) => Array.from({ length: 6 }, (_, i) => {
    const payload = { session_id: session, tool_name: "Bash", tool_input: { command: "npm test" } };
    const before = hook("pre-tool", payload);
    hook("post-tool", { ...payload, tool_response: { stdout: output(i), stderr: "" } });
    return JSON.stringify(before.stdout).includes("BLOCKED by StingyRoute");
  }).indexOf(true);
  it("stops at the third time", () => {
    assert.equal(run("times-node", (i) => `✔ the shop has a title (${i + 1}.7906ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ duration_ms ${218 + i}.5${i}2`), 2);
    assert.equal(run("times-tap", (i) => `not ok 1 - title\n  ---\n  duration_ms: ${i}.25\n  ...\n# fail 1\n# duration_ms ${90 + i}.1`), 2);
    assert.equal(run("times-jest", (i) => `1 failed\n${i}.41 s\nduration ${i}`), 2);
  });
  it("goes on while something else in the output changes", () => {
    assert.equal(run("times-progress", (i) => `ℹ pass ${i}\nℹ fail ${9 - i}\nℹ duration_ms 200.${i}`), -1);
  });
});

describe("two calls that take turns", () => {
  beforeEach(() => fs.rmSync(path.join(home, "hook-loops.json"), { force: true }));
  const config = { settings: { ...DEFAULT_SETTINGS } };
  const send = (event, payload) => handleHookEvent({ target: "claude", event, payload: { session_id: "s", cwd: home, ...payload }, config, persistMetrics: false }).stdout;
  const call = (command, result, { failed = false, session = "s" } = {}) => {
    const about = { session_id: session, tool_name: "Bash", tool_input: { command } };
    const said = send("pre-tool", about).hookSpecificOutput;
    if (said?.permissionDecision === "deny") return said.permissionDecisionReason;
    if (result !== undefined) send(failed ? "tool-failed" : "post-tool", { ...about, ...(failed ? { error: result } : { tool_response: { stdout: result, stderr: "" } }) });
    return "";
  };
  const run = (steps) => steps.findIndex((step) => call(...step));
  const turns = (count, step) => Array.from({ length: count }, (_, i) => step(i));

  it("stops at the third round, also when the commands fail", () => {
    assert.equal(run(turns(12, (i) => [i % 2 ? "npm test" : "npm run lint", "same"])), 4);
    fs.rmSync(path.join(home, "hook-loops.json"));
    assert.equal(run(turns(12, (i) => [i % 2 ? "npm test" : "npm run build", "Exit code 1\n1 failed", { failed: true }])), 4);
  });
  it("says what happened", () => {
    assert.match(turns(5, (i) => call(i % 2 ? "npm test" : "npm run lint", "same")).at(-1), /BLOCKED by StingyRoute: .*two.*Change approach/);
  });
  it("is not fooled by how long a run took", () => {
    assert.equal(run(turns(12, (i) => [i % 2 ? "npm test" : "npm run build", `1 failed in ${i}.4${i}s (${i + 100} ms)`])), 4);
  });
  it("lets work go on when a result changes, a file was edited, or the result is unknown", () => {
    assert.equal(run(turns(12, (i) => [i % 2 ? "npm test" : "npm run build", `${20 - i} failed`])), -1);
    fs.rmSync(path.join(home, "hook-loops.json"));
    assert.equal(run(turns(12, (i) => (i % 2 ? ["npm test", "1 failed"] : [`sed -i s/a/${i}/ a.js`, ""]))), -1);
    fs.rmSync(path.join(home, "hook-loops.json"));
    assert.equal(run(turns(12, (i) => [i % 2 ? "npm test" : "npm run build"])), -1);
  });
  // One screen action, and what the tool answers.
  const act = (tool, input, answer) => {
    const about = { tool_name: tool, tool_input: input };
    if (send("pre-tool", about).hookSpecificOutput?.permissionDecision === "deny") return "stopped";
    send("post-tool", { ...about, tool_response: answer });
    return "";
  };
  const runScreen = (steps) => { fs.rmSync(path.join(home, "hook-loops.json"), { force: true }); return steps.findIndex((step) => act(...step)); };
  const say = (text) => [{ type: "text", text }];
  const show = (id) => [{ type: "image", source: { type: "base64", media_type: "image/png", data: `${id}` } }];
  it("judges a screen action by the screen, and not by an answer that says nothing", () => {
    const pages = (i) => say(`### Page\n${"- button Next\n".repeat(30)}${i}`);
    // Playwright answers a click with the page itself.
    assert.equal(runScreen(turns(12, () => ["mcp__playwright__browser_click", { ref: "e4" }, pages(1)])), 2);
    assert.equal(runScreen(turns(12, (i) => ["mcp__playwright__browser_click", { ref: "e4" }, pages(i)])), -1);
    assert.equal(runScreen(turns(12, () => ["mcp__playwright__browser_press_key", { key: "Tab" }, say("Pressed")])), -1);
    assert.equal(runScreen(turns(12, (i) => ["mcp__computer-use__key", { text: i % 2 ? "space" : "Tab" }, say("ok")])), -1, "Tab and Space through checkboxes");
    assert.equal(runScreen(turns(40, () => ["mcp__computer-use__left_click", { coordinate: [5, 5] }, say("ok")])), 14, "never looking does not go on for ever");
    assert.notEqual(runScreen(turns(60, (i) => ["mcp__computer-use__key", { text: i % 2 ? "space" : "Tab" }, say("ok")])), -1);
  });
  it("does not take clicks on different things for the same click", () => {
    const at = (x, y) => ["mcp__computer-use__left_click", { coordinate: [x, y] }, say("ok")];
    const look = ["mcp__computer-use__screenshot", {}, show(1)];
    assert.equal(runScreen(turns(12, (i) => (i % 2 ? look : at(100, 100 + i * 20)))), -1);
    assert.equal(runScreen(turns(12, (i) => (i % 2 ? look : at(100, 100 + i)))), 4);
  });
  it("still stops the same look at the same page, and other tools, at the third time", () => {
    assert.equal(runScreen(turns(5, () => ["mcp__playwright__browser_snapshot", {}, say("empty")])), 2);
    assert.equal(runScreen(turns(5, () => ["Read", { file_path: "/a", action: "click" }, say("x")])), 2);
  });
  it("counts each session on its own", () => {
    assert.equal(run(turns(8, (i) => [i % 2 ? "npm test" : "npm run build", "same", { session: i % 4 < 2 ? "a" : "b" }])), -1);
  });
  it("still stops the same failing call at the third time, and not when it fails in a new way", () => {
    assert.equal(run(turns(5, () => ["npm test", "1 failed", { failed: true }])), 2);
    fs.rmSync(path.join(home, "hook-loops.json"));
    assert.equal(run(turns(5, (i) => ["npm test", `${9 - i} failed`, { failed: true }])), -1);
  });
});
