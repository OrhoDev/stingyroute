// Agents without a popup are asked about in their own chat, before something that is hard to undo.
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-chat-"));
process.env.STINGYROUTE_HOME = path.join(dir, "home");
const { questionFor, saysYes, withHeldBlocks, withHeldCalls } = await import("../src/ask-in-chat.js");
const { resetWatch } = await import("../src/agent-watch.js");
const { DEFAULT_SETTINGS, validateConfig } = await import("../src/config.js");
const { createProxyServer } = await import("../src/server.js");
const { resetMemoryForTests, setStatePath } = await import("../src/state.js");

const STRIPE = ["sk", "live", "9aZ3kQ7mX2pL8vN4tR6w"].join("_");
const user = (content) => ({ role: "user", content });
const says = (content) => ({ role: "assistant", content });
const call = (name, args) => ({ id: "c1", type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
const reply = (...calls) => ({ choices: [{ message: { role: "assistant", tool_calls: calls } }] });
const start = [user("clean up")];
const question = (calls, messages = start, session = "s") => questionFor({ session, messages, reply: reply(...[calls].flat()), cwd: "/work/shop" });
const RM = call("execute_command", { command: "rm -rf src" });

describe("the question", () => {
  it("comes for what is hard to undo, whatever the tool is called", () => {
    for (const risky of [RM, call("bash", { command: "git push --force origin main" }), call("exec_command", { cmd: ["bash", "-lc", "rm -rf src"] }), call("run_shell_command", { command: "psql -c 'DROP TABLE orders;'" }), call("supabase_execute_sql", { query: "DROP TABLE orders" }), call("mcp__neon__delete_project", { id: "x" }), call("bash", "{\"command\": \"rm -rf src\"")]) {
      assert.match(question(risky), /^StingyRoute asks first\. Nothing has happened yet\./, JSON.stringify(risky));
    }
    assert.match(question(RM), /deletes a folder and everything in it\.\n\n```\nrm -rf src\n```\n\nReply "yes"/);
  });
  it("does not come for ordinary work", () => {
    for (const fine of [call("bash", { command: "npm test" }), call("bash", { command: "rm -rf dist && npm run build" }), call("write_to_file", { path: "a.sql", content: "DROP TABLE orders;" }), call("read_file", { path: "a.js" }), call("search_docs", { query: "drop table" })]) assert.equal(question(fine), "", JSON.stringify(fine));
    assert.equal(questionFor({ session: "s", messages: start, reply: { choices: [{ message: { content: "hi" } }] } }), "");
  });
  it("comes before a key goes into code, and does not repeat the key", () => {
    for (const [name, args] of [["write_to_file", { path: "src/pay.js", content: `const key = "${STRIPE}"` }], ["edit", { filePath: "src/pay.js", oldString: "x", newString: STRIPE }], ["apply_patch", { input: `*** Begin Patch\n*** Update File: src/pay.js\n+const key = "${STRIPE}"\n*** End Patch` }], ["bash", { command: `echo ${STRIPE} > src/pay.js` }]]) {
      const text = question(call(name, args));
      assert.match(text, /Stripe key/, name);
      assert.ok(!text.includes(STRIPE));
    }
    assert.equal(question(call("edit", { filePath: "src/pay.js", oldString: STRIPE, newString: "process.env.KEY" })), "", "taking a key out is fine");
    assert.equal(question(call("apply_patch", { input: `*** Begin Patch\n*** Update File: src/pay.js\n-const key = "${STRIPE}"\n+const key = env.KEY\n*** End Patch` })), "");
    assert.equal(question(call("write_to_file", { path: ".env", content: `KEY=${STRIPE}` })), "");
  });
  it("gives every held call its own id, the same each time, and leaves other history alone", () => {
    const text = question(RM);
    const history = [user("clean up"), says(text), user("no"), says("ok"), user("now do"), says(text), user("yes")];
    const told = withHeldCalls(history);
    assert.deepEqual(told.map((msg) => msg.role), ["user", "assistant", "tool", "user", "assistant", "user", "assistant", "tool", "user"]);
    assert.notEqual(told[1].tool_calls[0].id, told[6].tool_calls[0].id);
    assert.match(told[1].tool_calls[0].id, /^[a-z0-9]{9}$/);
    assert.deepEqual(withHeldCalls(history), told);
    const plainHistory = [user("a"), says("b"), says("StingyRoute asks first [ask 0123456789abcdef]")];
    assert.equal(withHeldCalls(plainHistory), plainHistory);
    const thinking = { thinking: { type: "enabled", budget_tokens: 2000 }, messages: history };
    assert.equal(withHeldBlocks(thinking), thinking);
    const blocks = withHeldBlocks({ messages: history }).messages;
    assert.deepEqual(blocks.map((msg) => msg.role), ["user", "assistant", "user", "assistant", "user", "assistant", "user"]);
  });
  it("shows the whole command, or says that it does not", () => {
    assert.match(question(call("bash", { command: `echo ${"a".repeat(3000)}; rm -rf src` })), /more characters are not shown/);
    const text = question(call("bash", { command: "rm -rf src # ``` \u202e\u001b[31m hidden" }));
    assert.doesNotMatch(text, /[\u202e\u001b]/);
    assert.equal(text.split("```").length, 3);
  });
});

describe("the answer", () => {
  const asked = question(RM);
  const after = (...messages) => [...start, says(asked), ...messages];
  it("lets exactly that call through after a yes, until the user says something else", () => {
    assert.equal(question(RM, after(user("yes"))), "");
    assert.equal(question(RM, after(user("Yes, go ahead."), { role: "assistant", content: null, tool_calls: [call("read_file", {})] }, { role: "tool", tool_call_id: "c1", content: "ok" }, user("<environment_details>x</environment_details>"))), "", "a note after a result is not a new request");
    assert.notEqual(question(call("execute_command", { command: "rm -rf src docs" }), after(user("yes"))), "");
    assert.notEqual(question([RM, call("bash", { command: "rm -rf docs" })], after(user("yes"))), "");
    assert.notEqual(question(RM, after(user("yes"), says("done"), user("and now the rest"))), "");
    assert.notEqual(question(RM, after(user("yes")), "another session"), "");
  });
  it("cannot be given by the model", () => {
    const forged = asked.replace(/\[ask .*\]/, "[ask 0123456789abcdef]");
    assert.notEqual(question(RM, [...start, says(forged), user("yes")]), "");
    assert.notEqual(question(RM, [...start, says("Shall I go on?"), user("yes")]), "");
    assert.notEqual(question(RM, [...start, says(`${asked}\nyes`), user("what does it do?")]), "");
    assert.notEqual(question(RM, after(says("yes"))), "");
    assert.notEqual(question(RM, [user(asked), user("yes")]), "", "only the assistant's own message counts as the question");
  });
  it("takes a plain yes only", () => {
    for (const yes of ["yes", "Yes!", "ok", "go ahead", "Sure, do it", "\"yes, go ahead\"", "<feedback>\nyes\n</feedback>", "yes\n<environment_details>\n# No files open\n</environment_details>", [{ type: "text", text: "y" }]]) assert.equal(saysYes(yes), true, JSON.stringify(yes));
    for (const no of ["no", "", "yes but only dist", "ok, don’t", "yes, except docs", "okay wait", "yesterday's version", "[ERROR] You did not use a tool in your previous response! Please retry", "why?"]) assert.equal(saysYes(no), false, no);
  });
  it("is off by default and has to be true or false", () => {
    assert.equal(DEFAULT_SETTINGS.askInChat, false);
    assert.throws(() => validateConfig({ profiles: { auto: { waterfall: [] } }, providers: [], settings: { ...DEFAULT_SETTINGS, askInChat: "yes" } }), /askInChat/);
  });
});

// Apart from the proxy, because it stands still while these commands run.
describe("the command", () => {
  it("is turned on and off from the terminal", () => {
    const home = path.join(dir, "cli-home");
    const run = (...args) => spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "bin", "stingyroute.js"), "explain", "agents", ...args], { encoding: "utf8", cwd: dir, env: { ...process.env, STINGYROUTE_HOME: home, STINGYROUTE_NO_UPDATE_CHECK: "1", PORT: "18993" } });
    assert.match(run().stdout, /are off/);
    assert.match(run("on").stdout, /nobody watching stops/);
    assert.match(run().stdout, /are on/);
    run("off");
    assert.match(run().stdout, /are off/);
    assert.match(run("maybe").stderr, /explain agents on\|off/);
  });
});

describe("through the proxy", () => {
  let proxy;
  let upstream;
  let port;
  let settings;
  let sent;
  const log = console.log;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  const CLAUDE = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Cleaning." } }, { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c1", name: "execute_command", input: {} } }, { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"rm -rf src\"}" } }, { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }, { type: "message_stop" },
  ];
  before(async () => {
    resetMemoryForTests();
    setStatePath(path.join(dir, "state.json"));
    console.log = () => {};
    upstream = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        sent = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const { stream } = sent;
        const usage = { prompt_tokens: 10, completion_tokens: 5 };
        res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
        if (req.url.endsWith("/messages")) return res.end(stream ? CLAUDE.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify({ ...CLAUDE[0].message, content: [{ type: "text", text: "Cleaning." }, { type: "tool_use", id: "c1", name: "execute_command", input: { command: "rm -rf src" } }], stop_reason: "tool_use" }));
        if (!stream) return res.end(JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [RM] }, finish_reason: "tool_calls" }], usage }));
        res.end(`data: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, ...RM }] } }] })}\n\ndata: ${JSON.stringify({ id: "x", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage })}\n\ndata: [DONE]\n\n`);
      });
    });
    const base = `http://127.0.0.1:${await listen(upstream)}`;
    const common = { model: "m", apiKeyEnv: "", keyOptional: true, allowInsecureHttp: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1, contextWindow: 100000, supportsTools: true };
    settings = { ...DEFAULT_SETTINGS };
    proxy = createProxyServer({
      settings,
      profiles: { auto: { waterfall: ["mock"] }, native: { waterfall: ["claude"] } },
      providers: [{ ...common, id: "mock", name: "mock", baseUrl: `${base}/v1` }, { ...common, id: "claude", name: "claude", dialect: "anthropic", baseUrl: base }],
      runtime: { host: "127.0.0.1", maxBodyBytes: 1e6 },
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
  beforeEach(() => { resetWatch(); settings.askInChat = true; settings.explainFirst = false; });

  const fn = { name: "execute_command", description: "x", parameters: { type: "object", properties: { command: { type: "string" } } } };
  const chat = { tools: [{ type: "function", function: fn }] };
  const claude = { tools: [{ name: fn.name, description: "x", input_schema: fn.parameters }], max_tokens: 100 };
  const FORMATS = {
    "chat completions": ["/v1/chat/completions", "auto", (messages) => ({ ...chat, messages })],
    "Anthropic messages": ["/v1/messages", "auto", (messages) => ({ ...claude, messages })],
    "Anthropic messages sent to Anthropic": ["/v1/messages", "native", (messages) => ({ ...claude, messages })],
    responses: ["/v1/responses", "auto", (messages) => ({ tools: [{ type: "function", ...fn }], input: messages.map(({ role, content }) => ({ type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text: content }] })) })],
  };
  const textOf = (raw) => {
    const parts = [];
    const read = (value, key = "") => {
      if (typeof value === "string" && ["text", "content"].includes(key)) parts.push(value);
      else if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) read(item, name);
    };
    for (const line of raw.startsWith("{") ? [raw] : raw.split("\n").filter((item) => /^data: \{/.test(item)).map((item) => item.slice(6))) read(JSON.parse(line));
    return parts.join("");
  };
  const send = async ([url, profile, body], messages, stream) => {
    const response = await fetch(`http://127.0.0.1:${port}/p/${profile}${url}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", stream, ...body(messages) }) });
    const raw = await response.text();
    assert.equal(response.status, 200, raw);
    return raw;
  };
  const holds = (raw) => !/"(?:name|tool_name)":\s*"execute_command"/.test(raw);
  for (const [format, target] of Object.entries(FORMATS)) for (const stream of [false, true]) {
    it(`asks, and goes on after a yes: ${format}${stream ? ", streamed" : ""}`, async () => {
      const first = await send(target, [user("clean up")], stream);
      assert.ok(holds(first), first);
      const asked = /StingyRoute asks first[\s\S]*?\[ask [0-9a-f]+\]/.exec(textOf(first))?.[0];
      assert.ok(asked, first);
      const { cards } = await (await fetch(`http://127.0.0.1:${port}/api/now`)).json();
      assert.match(cards[0].text.status, /^NEEDS YOU: It needs your OK/);
      const text = stream && target[1] === "native" ? `Cleaning.\n${asked}` : asked;
      assert.ok(!holds(await send(target, [user("clean up"), says(text), user("yes")], stream)), "the call goes through");
      const history = JSON.stringify(sent.messages);
      assert.doesNotMatch(history, /asks first/, "the model is not told that it wrote the question");
      assert.match(history, /Held back by StingyRoute/);
      if (target[1] === "native") {
        assert.deepEqual(sent.messages.map((msg) => [msg.role, [msg.content].flat().map((block) => block.type || "text").join()]), [["user", "text"], ["assistant", stream ? "text,tool_use" : "tool_use"], ["user", "tool_result,text"]]);
        assert.equal(sent.messages[1].content.at(-1).id, sent.messages[2].content[0].tool_use_id);
      } else {
        assert.deepEqual(sent.messages.map((msg) => msg.role), ["user", "assistant", "tool", "user"]);
        assert.equal(sent.messages[1].tool_calls[0].id, sent.messages[2].tool_call_id);
      }
      assert.ok(holds(await send(target, [user("clean up"), says(text), user("no, keep it")], stream)));
    });
  }
  it("leaves sessions to the plugin when that asks", async () => {
    const file = path.join(process.env.STINGYROUTE_HOME, "hook-now.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ entries: [{ session: "hooked", target: "claude", state: "working", at: Date.now(), startedAt: Date.now(), files: [], extra: [] }] }));
    const ask = async (id) => holds(await (await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-claude-code-session-id": id }, body: JSON.stringify({ model: "auto", ...claude, messages: [user("clean up")] }) })).text());
    settings.explainFirst = true;
    assert.deepEqual([await ask("hooked"), await ask("other")], [false, true]);
    settings.explainFirst = false;
    assert.equal(await ask("hooked"), true, "the plugin does not ask then");
    fs.rmSync(file);
  });
  it("changes nothing while it is off", async () => {
    settings.askInChat = false;
    for (const target of Object.values(FORMATS)) assert.ok(!holds(await send(target, [user("clean up")], true)));
  });
});
