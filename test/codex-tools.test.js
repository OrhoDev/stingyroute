// Codex describes its tools in namespaces, as free-text "custom" tools, and with its newest models as an input item.
// The shapes here were recorded from Codex 0.180.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chatResponseToResponses, responsesRequestToChat, responsesToolMap, streamChatToResponsesSse } from "../src/adapters/responses-front.js";

const fn = (name, properties = {}) => ({ type: "function", name, description: `${name} tool`, strict: false, parameters: { type: "object", properties } });
const EXEC = { type: "custom", name: "exec", description: "Run JavaScript", format: { type: "grammar", syntax: "lark", definition: "start: SOURCE" } };
const NEWEST = {
  model: "auto",
  tool_choice: "auto",
  input: [
    { type: "additional_tools", role: "developer", tools: [
      { type: "namespace", name: "functions", description: "", tools: [EXEC, fn("wait", { cell_id: { type: "string" } })] },
      { type: "namespace", name: "collaboration", description: "", tools: [fn("wait_agent")] },
    ] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "go" }] },
  ],
};
const OLDER = {
  model: "auto",
  input: "go",
  tools: [fn("exec_command", { cmd: { type: "string" } }), { type: "namespace", name: "goals", description: "", tools: [fn("get_goal")] }, { type: "web_search", external_web_access: true }],
};
const names = (body) => responsesRequestToChat(body).tools.map((tool) => tool.function.name);
const reply = (name, args) => ({ choices: [{ message: { tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] });
const back = (body, name, args) => chatResponseToResponses(reply(name, args), "auto", responsesToolMap(body)).output[0];

describe("Codex tools on the API-key route", () => {
  it("gives the provider every tool as a plain function", () => {
    assert.deepEqual(names(NEWEST), ["exec", "wait", "collaboration__wait_agent"]);
    const exec = responsesRequestToChat(NEWEST).tools[0].function;
    assert.deepEqual(exec.parameters.required, ["input"]);
    assert.match(exec.description, /Run JavaScript[\s\S]*start: SOURCE/);
    assert.deepEqual(names(OLDER), ["exec_command", "goals__get_goal"], "web search runs at OpenAI, so it is left out");
  });

  it("still refuses a hosted tool when nothing else could do the work", () => {
    for (const type of ["web_search", "file_search"]) assert.throws(() => responsesRequestToChat({ model: "auto", input: "x", tools: [{ type }] }), /Unsupported tool type/);
    assert.throws(() => responsesRequestToChat({ ...OLDER, tool_choice: { type: "web_search" } }), /Unsupported tool type/);
    assert.throws(() => responsesRequestToChat({ ...OLDER, tools: [...OLDER.tools, { type: "file_search" }] }), /Unsupported tool type/);
  });

  it("turns the model's calls back into the ones Codex runs", () => {
    const exec = back(NEWEST, "exec", { input: "text(1)" });
    assert.deepEqual([exec.type, exec.name, exec.input, exec.call_id, "arguments" in exec], ["custom_tool_call", "exec", "text(1)", "c1", false]);
    const wait = back(NEWEST, "collaboration__wait_agent", { timeout_ms: 5 });
    assert.deepEqual([wait.type, wait.namespace, wait.name, wait.arguments], ["function_call", "collaboration", "wait_agent", '{"timeout_ms":5}']);
    const plain = back(OLDER, "exec_command", { cmd: "ls" });
    assert.deepEqual([plain.type, plain.name, "namespace" in plain], ["function_call", "exec_command", false]);
  });

  it("streams a free-text call with its own events", () => {
    const sse = streamChatToResponsesSse(reply("exec", { input: "text(1)" }), "auto", responsesToolMap(NEWEST));
    const events = [...sse.matchAll(/^data: (\{.*)$/gm)].map((match) => JSON.parse(match[1]));
    assert.equal(events.find((event) => event.type === "response.custom_tool_call_input.done").input, "text(1)");
    assert.equal(events.find((event) => event.type === "response.output_item.done").item.type, "custom_tool_call");
    assert.ok(!events.some((event) => /function_call_arguments/.test(event.type)));
  });

  it("keeps earlier calls and results in the history", () => {
    const { messages } = responsesRequestToChat({ ...NEWEST, input: [...NEWEST.input,
      { type: "custom_tool_call", call_id: "a", name: "exec", input: "text(1)" },
      { type: "custom_tool_call_output", call_id: "a", output: [{ type: "input_text", text: "Script completed\n" }, { type: "input_text", text: "1" }] },
      { type: "custom_tool_call_output", call_id: "a", output: "a later notice" },
      { type: "function_call", call_id: "b", namespace: "collaboration", name: "wait_agent", arguments: "{}" },
      { type: "function_call_output", call_id: "b", output: "done" },
    ] });
    assert.deepEqual(messages.slice(1).map((msg) => [msg.role, msg.tool_calls?.[0].function ?? msg.content]), [
      ["assistant", { name: "exec", arguments: '{"input":"text(1)"}' }],
      ["tool", "Script completed\n1\na later notice"],
      ["assistant", { name: "collaboration__wait_agent", arguments: "{}" }],
      ["tool", "done"],
    ]);
  });

  it("keeps long or unusual names valid and distinct", () => {
    const long = (end) => fn(`${"x".repeat(70)}${end}`);
    const body = { model: "auto", input: "x", tools: [{ type: "namespace", name: "mcp__my.server__", tools: [fn("read"), long("1"), long("2")] }] };
    const sent = names(body);
    assert.equal(sent[0], "mcp__my_server__read");
    assert.equal(new Set(sent).size, 3);
    for (const name of sent) assert.match(name, /^[\w-]{1,64}$/);
    assert.deepEqual([back(body, sent[2], {}).namespace, back(body, sent[2], {}).name], ["mcp__my.server__", `${"x".repeat(70)}2`]);
  });
});
