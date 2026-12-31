// Undo for agents that use the proxy: a copy of the project before the first change of each request.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-agent-undo-"));
process.env.STINGYROUTE_HOME = path.join(dir, "home");
const { isLocalFolder } = await import("../src/agent-copy.js");
const { resetWatch } = await import("../src/agent-watch.js");
const { DEFAULT_SETTINGS } = await import("../src/config.js");
const { createProxyServer } = await import("../src/server.js");
const { resetMemoryForTests, setStatePath } = await import("../src/state.js");
const { findProject, listCopies, runUndoCli } = await import("../src/undo.js");

const user = (content) => ({ role: "user", content });
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
const log = console.log;
let proxy;
let upstream;
let settings;
let runtime;
let port;
let answer;
let count = 0;

function project(name) {
  const root = path.join(dir, `${name}${count += 1}`);
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.js"), "one\n");
  return root;
}
const file = (root) => path.join(root, "src", "a.js");
const call = (name, args) => ({ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } });
const WRITE = call("write_to_file", { path: "src/a.js", content: "two" });
const done = [{ role: "assistant", content: null, tool_calls: [WRITE] }, { role: "tool", tool_call_id: "c1", content: "ok" }];
const send = async (root, { messages = [user("change it")], reply = WRITE, headers = {}, stream = false } = {}) => {
  answer = () => reply;
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ model: "auto", stream, messages: [{ role: "system", content: `Working directory: ${root}` }, ...messages], tools: [{ type: "function", function: { name: "write_to_file", parameters: { type: "object" } } }] }) });
  assert.equal(response.status, 200, await response.clone().text());
  return response.text();
};
const copies = (root) => (findProject(root) ? listCopies(root).length : 0);
const undo = async (root) => { await runUndoCli({ _: ["undo"], yes: true }, { cwd: root, log: () => {} }); return fs.readFileSync(file(root), "utf8"); };
const card = async () => (await (await fetch(`http://127.0.0.1:${port}/api/now`)).json()).cards[0].text.lines;

before(async () => {
  resetMemoryForTests();
  setStatePath(path.join(dir, "state.json"));
  console.log = () => {};
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const reply = await answer(body);
      res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
      if (!body.stream) return res.end(JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [reply] }, finish_reason: "tool_calls" }] }));
      res.end(`data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...reply }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  settings = { ...DEFAULT_SETTINGS };
  runtime = { host: "127.0.0.1", maxBodyBytes: 1e6 };
  proxy = createProxyServer({
    settings, runtime, profiles: { auto: { waterfall: ["mock"] } },
    providers: [{ id: "mock", name: "mock", model: "m", baseUrl: `http://127.0.0.1:${await listen(upstream)}/v1`, apiKeyEnv: "", keyOptional: true, allowInsecureHttp: true, enabled: true, isFree: true, inputCostPer1M: 1, outputCostPer1M: 1, contextWindow: 100000, supportsTools: true }],
  });
  port = await listen(proxy);
});
after(async () => {
  console.log = log;
  await close(proxy);
  await close(upstream);
  resetMemoryForTests();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
beforeEach(() => { resetWatch(); settings.askInChat = true; });

describe("undo for agents that use the proxy", () => {
  it("copies the project before the call goes out, once for each request", async () => {
    for (const stream of [false, true]) {
      const root = project("shop");
      await send(root, { stream });
      assert.equal(copies(root), 1, "before the agent has the call");
      fs.writeFileSync(file(root), "two\n");
      await send(root, { stream, messages: [user("change it"), ...done] });
      assert.equal(copies(root), 1);
      assert.match((await card()).find(([label]) => label === "To go back")[1], /^run "stingyroute undo"/);
      assert.equal(await undo(root), "one\n");
    }
  });
  it("goes back one request at a time, also when two chats begin with the same words", async () => {
    const root = project("shop");
    await send(root);
    fs.writeFileSync(file(root), "two\n");
    await send(root);
    fs.writeFileSync(file(root), "three\n");
    assert.equal(await undo(root), "two\n");
  });
  it("copies the right project when two such chats overlap", async () => {
    const [first, second] = [project("first"), project("second")];
    let go;
    const wait = new Promise((resolve) => { go = resolve; });
    const slow = send(first);
    answer = async () => { await wait; return WRITE; };
    await new Promise((resolve) => setTimeout(resolve, 100));
    await send(second);
    go();
    await slow;
    assert.deepEqual([copies(first), copies(second)], [1, 1]);
  });
  it("brings back what an agreed command deleted", async () => {
    const root = project("shop");
    const rm = call("bash", { command: "rm -rf src" });
    const question = JSON.parse(await send(root, { reply: rm })).choices[0].message.content;
    assert.match(question, /asks first/);
    assert.equal(copies(root), 0, "nothing happens yet");
    assert.match(await send(root, { reply: rm, messages: [user("change it"), { role: "assistant", content: question }, user("yes")] }), /"bash"/);
    fs.rmSync(path.join(root, "src"), { recursive: true });
    assert.equal(await undo(root), "one\n");
  });
  it("makes none for reading, while it is off, or for an agent that is not on this computer", async () => {
    const root = project("shop");
    await send(root, { reply: call("read_file", { path: "src/a.js" }) });
    settings.askInChat = false;
    await send(root);
    settings.askInChat = true;
    await send(root, { headers: { "x-forwarded-for": "203.0.113.5" } });
    assert.equal(copies(root), 0);
  });
  it("lets the agent go on when a copy is not possible, and says so", async () => {
    assert.match(await send(os.homedir()), /write_to_file/);
    assert.match((await card()).find(([label]) => label === "Undo")[1], /^not possible\. .*not a project folder/);
    assert.match(await send(path.join(dir, "missing")), /write_to_file/);
    assert.match((await card()).find(([label]) => label === "Undo")[1], /missing, or not on this computer/);
    resetWatch();
    assert.match(await send(""), /write_to_file/);
    assert.match((await card()).find(([label]) => label === "Undo")[1], /did not say which folder/);
    resetWatch();
    await send("", { reply: call("read_file", { path: "src/a.js" }) });
    assert.equal((await card()).find(([label]) => label === "Undo"), undefined, "nothing to undo after reading");
  });
  it("never opens a network folder", () => {
    for (const folder of ["\\\\server\\share", "//server/share", "", "shop", undefined]) assert.equal(isLocalFolder(folder), false, String(folder));
    assert.equal(isLocalFolder(dir), true);
  });
});
