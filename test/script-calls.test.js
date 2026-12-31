// Agents such as OpenCode 2 put their tool calls into a small program. The program is only read, never run.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { questionFor } from "../src/ask-in-chat.js";
import { callsInScript } from "../src/script-calls.js";

const STRIPE = ["sk", "live", "9aZ3kQ7mX2pL8vN4tR6w"].join("_");
const ask = (code, name = "execute") => questionFor({ session: "s", messages: [{ role: "user", content: "clean up" }], reply: { choices: [{ message: { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify({ code }) } }] } }] }, cwd: "/work/shop" });
const first = (code) => callsInScript(code)[0];

describe("calls inside a program", () => {
  it("are read with their arguments", () => {
    assert.deepEqual(first('return await tools.db.execute_sql({ query: "SELECT 1", limit: 5, deep: { a: ["x", `y`] } })'), { path: ["db", "execute_sql"], args: { query: "SELECT 1", limit: "5", deep: { a: ["x", "y"] } } });
    assert.deepEqual(first(`await tools["my-db"]['run-sql']({ 'query': 'it\\'s \\x41\\u0042\\n' })`), { path: ["my-db", "run-sql"], args: { query: "it's AB\n" } });
    assert.deepEqual(callsInScript("const a = await Promise.allSettled([tools.a.one({}), tools.b.two()])").map(({ path }) => path.join(".")), ["a.one", "b.two"]);
  });
  it("are followed through names, joined text and input blocks", () => {
    for (const code of [
      'const sql = "DROP TABLE orders"\nawait tools.db.run({ query: sql })',
      'const query = "DROP TABLE orders"\nawait tools.db.run({ query })',
      'const table = "orders"\nawait tools.db.run({ query: `DROP TABLE ${table}` })',
      'const table = "orders"; await tools.db.run({ query: "DROP TABLE " + table })',
      'await tools.db.run({ query: ["DROP", "TABLE", "orders"].join(" ") })',
      'const input = { query: "DROP TABLE orders" }\nawait tools.db.run(input)',
      'const base = { query: "DROP TABLE orders" }\nawait tools.db.run({ ...base, limit: 1 })',
      'const db = tools.db\nawait db.run({ query: "DROP TABLE orders" })',
      'const { run } = tools.db\nawait run({ query: "DROP TABLE orders" })',
      'const { run: go } = tools.db\nawait go({ query: "DROP TABLE orders" })',
      "// @input: sql <<'END'\nDROP TABLE orders\nEND\nawait tools.db.run({ query: inputs.sql })",
    ]) assert.equal(first(code)?.args.query, "DROP TABLE orders", code);
  });
  it("are not found in text, comments or patterns", () => {
    for (const code of ['return "tools.db.run({})"', "// tools.db.run({})\nreturn 1", "/* tools.db.run({}) */", "return `tools.db.run({})`", "return /tools.db.run({})/.test('x')", "return my.tools.db.run({})", "return tools.db.name"]) assert.deepEqual(callsInScript(code), [], code);
    assert.equal(callsInScript("const quote = /[\"'`]/g\nawait tools.db.run({ query: \"SELECT 1\" })").length, 1);
  });
  it("never fail or hang on broken or strange programs", () => {
    for (const code of ["", "tools.", "tools.a(", 'tools.a({ x: "', "tools.a({ x: `${", "tools.a({ x: `${`${", "tools[", "const a = a\ntools.x.y({ q: a })", "const a = b, b = a\ntools.x.y({ q: a + b })", "}}}))) tools.a.b({})", "// @input: x <<'END'\nno end", "\\u{110000}", "tools.a.b({ q: '\\u{110000}' })", "`".repeat(5000), "tools.a.b([".repeat(3000), "${".repeat(5000)]) assert.ok(Array.isArray(callsInScript(code)), code.slice(0, 40));
    const started = Date.now();
    for (const grow of ["a@ + a@", "[a@, a@, a@]", "{ x: a@, y: a@, z: a@ }", "`${a@}${a@}${a@}`"]) callsInScript(`const a0 = "${"x".repeat(1000)}"\n${Array.from({ length: 60 }, (_, i) => `const a${i + 1} = ${grow.replaceAll("@", i)}\n`).join("")}await tools.a.b({ q: a60, r: a18 })`);
    callsInScript(Array.from({ length: 12000 }, (_, i) => `// @input: a${i} <<'E${i}'\n`).join("") + "tools.a.b()");
    callsInScript(`${"const { a ".repeat(30000)}tools.a.b()`);
    callsInScript(`${"const a = 'x' + b\n".repeat(20000)}${"await tools.a.b({ q: a })\n".repeat(20000)}`);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
  });
});

describe("the question about a program", () => {
  it("comes when one of its steps is hard to undo, and shows that step", () => {
    const text = ask('const rows = await tools.db.execute_sql({ query: "SELECT 1" })\nawait tools.db.execute_sql({ query: "DROP TABLE orders;" })');
    assert.match(text, /^StingyRoute asks first\. Nothing has happened yet\.\n\nThis deletes data from a database\. It is one step of a small program, and a yes runs all of it\.\n\n```\ndb\.execute_sql \{"query":"DROP TABLE orders;"\}\n```\n\nReply "yes"/);
    assert.doesNotMatch(text, /SELECT 1/);
    for (const code of [
      'await tools.shell({ command: "rm -rf src" })',
      "// @input: cmd <<'END'\nrm -rf src\nEND\nreturn await tools.shell({ command: inputs.cmd })",
      'const dir = pick()\nawait tools.shell({ command: `rm -rf ${dir}` })',
      'for (const command of ["npm test", "rm -rf src"]) await tools.shell({ command })',
      'const run = (command) => tools.shell({ command })\nawait run("rm -rf src")',
      'await Promise.all(["src", "rm -rf docs"].map((item) => tools.shell({ command: item })))',
      'let sql = "SELECT 1;"\nsql += "DROP TABLE orders;"\nawait tools.db.query({ sql })',
      'await tools.shell({ command: clean ? "rm -rf src" : "ls" })',
      'const run = (command) => { log(`${command}`); return tools.shell({ command: `cd shop && ${command}` }) }\nawait run("ls -la")\nawait run("rm -rf src")',
      'const go = (command) => tools.shell({ command })\nconst full = "cd shop && " + part\nawait tools.log.add({ text: full })\nawait tools.shell({ command: full })\nconst part = ["rm -rf src"].find(Boolean)',
      'for (const step of [{ command: "npm test" }, { command: "rm -rf src" }]) await tools.shell({ command: step.command })',
      'const dir = "src"\nawait Promise.all([`ls ${dir}`, `rm -rf ${dir}`].map((command) => tools.shell({ command })))',
      'const all = [...tools.shell({ command: "rm -rf src" })]',
      'await tools.supabase.delete_project({ id: "x" })',
      'await tools.docs.delete_project({ id: "x" })',
    ]) assert.match(ask(code), /asks first/, code);
  });
  it("shows every such step once", () => {
    const text = ask('await tools.shell({ command: "rm -rf src" })\nawait tools.shell({ command: "rm -rf src" })\nawait tools.db.run({ query: "TRUNCATE orders" })');
    assert.equal(text.split("rm -rf src").length, 2);
    assert.match(text, /TRUNCATE orders/);
  });
  it("comes before a key goes into code, and does not repeat the key", () => {
    const text = ask(`await tools.write({ path: "src/pay.js", content: 'const key = "${STRIPE}"' })`);
    assert.match(text, /Stripe key/);
    assert.ok(!text.includes(STRIPE));
  });
  it("does not come for ordinary programs", () => {
    for (const code of [
      'return await tools.db.execute_sql({ query: "SELECT count(*) FROM orders" })',
      'await tools.shell({ command: "npm test" })',
      'const dir = "dist"\nawait tools.shell({ command: `rm -rf ${dir} && npm run build` })',
      'await tools.write({ path: "docs/clean.md", content: "Run rm -rf src to start over" })\nawait tools.shell({ command: next })',
      'await tools.chat.send({ text: "How do I DROP TABLE orders?" })',
      'const files = await tools.list({ path: "." })\nfor (const file of files) await tools.shell({ command: `cat ${file}` })',
      "return 1 + 1",
    ]) assert.equal(ask(code), "", code);
  });
});
