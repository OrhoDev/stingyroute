import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { alignTools, applyLeadTransforms, optimizeRequest, relocateVolatileSystem, redactSecrets, OUTPUT_STYLE_LINES, classifyContentKind, optimizeText, detectClipKind } from "../src/optimizer.js";
import { prepareOpenAIBody } from "../src/adapters/openai.js";

const settings = {
  redactSecretsOnFreeTiers: true,
  historyTruncation: "free-only",
  keepRecentToolMessages: 2,
  olderToolMaxChars: 40,
  singleToolMaxChars: 80,
  safeTrailingRuntimeNote: false,
};

describe("optimizer", () => {
  let blobDir;

  before(() => {
    blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-blobs-"));
  });

  after(() => {
    fs.rmSync(blobDir, { recursive: true, force: true });
  });

  it("sorts tools by name and object keys without reordering enum/required arrays", () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "zeta",
          parameters: {
            type: "object",
            required: ["b", "a"],
            properties: { b: { type: "string", enum: ["z", "a"] }, a: { type: "number" } },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "alpha",
          parameters: { properties: { q: { type: "string" } }, type: "object", required: ["q"] },
        },
      },
    ];
    const sorted = alignTools(tools);
    assert.equal(sorted[0].function.name, "alpha");
    assert.equal(sorted[1].function.name, "zeta");
    assert.deepEqual(Object.keys(sorted[1].function.parameters), ["properties", "required", "type"]);
    assert.deepEqual(sorted[1].function.parameters.required, ["b", "a"]);
    assert.deepEqual(sorted[1].function.parameters.properties.b.enum, ["z", "a"]);
  });

  it("relocates only explicit volatile system lines and leaves static dates/UUIDs", () => {
    const messages = [
      {
        role: "system",
        content: "Policy date: 2024-01-01\nTicket 550e8400-e29b-41d4-a716-446655440000\nCurrent time: 12:01\nKeep this rule.",
      },
      { role: "user", content: "hello" },
    ];
    const next = relocateVolatileSystem(messages, settings);
    assert.match(next[0].content, /Policy date: 2024-01-01/);
    assert.match(next[0].content, /550e8400-e29b-41d4-a716-446655440000/);
    assert.doesNotMatch(next[0].content, /Current time: 12:01/);
    assert.match(next[1].content, /\[Runtime Context\]/);
    assert.match(next[1].content, /Current time: 12:01/);
  });

  it("does not mutate a historical user message during a tool loop", () => {
    const messages = [
      { role: "system", content: "Current time: 12:01\nStay stable." },
      { role: "user", content: "original user turn" },
      { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "result" },
    ];
    const next = relocateVolatileSystem(messages, settings);
    assert.equal(next[1].content, "original user turn");
    assert.match(next[0].content, /Current time: 12:01/);
  });

  it("redacts common leaked secrets", () => {
    const sample = [
      "sk-abcdefghijklmnopqrstuvwxyz",
      "sk-ant-abcdefghijklmnopqrstuvwxyz",
      "sk-or-v1-abcdefghijklmnopqrstuvwxyz",
      "AIzaSyA-abcdefghijklmnopqrstuvwxyz1234",
      "vaaya_sk_abcdefghijkl",
      "ghp_abcdefghijklmnopqrstuvwx",
      "AKIAIOSFODNN7EXAMPLE",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    ].join("\n");
    const redacted = redactSecrets(sample);
    assert.equal((redacted.match(/\[REDACTED_SECRET\]/g) || []).length >= 8, true);
    assert.doesNotMatch(redacted, /sk-abcdefghijklmnop/);
    assert.doesNotMatch(redacted, /AIzaSyA/);
    assert.doesNotMatch(redacted, /vaaya_sk_/);
    assert.doesNotMatch(redacted, /ghp_/);
    assert.doesNotMatch(redacted, /AKIAIOSFODNN7EXAMPLE/);
  });

  it("redacts Stripe, Slack, labeled AWS secrets, and PEM private keys", () => {
    const stripe = "sk_live_51ABCDEFGHIJKLMNOPQRSTUV";
    const restricted = "rk_live_51ABCDEFGHIJKLMNOPQRSTUV";
    const slack = "xoxb-123456789012-123456789012-abcdefghijklmnopqrstuvwx";
    const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----";
    const redacted = redactSecrets([stripe, restricted, slack, `aws_secret_access_key=${aws}`, pem].join("\n"));
    assert.equal(redacted.includes(stripe), false);
    assert.equal(redacted.includes(restricted), false);
    assert.equal(redacted.includes(slack), false);
    assert.equal(redacted.includes(aws), false);
    assert.equal(redacted.includes("BEGIN PRIVATE KEY"), false);
    assert.match(redactSecrets("see src/task-management-dashboard.ts"), /task-management-dashboard/);
    assert.equal(redactSecrets(null), "");
    assert.equal(redactSecrets("sk_live_short"), "sk_live_short");
  });

  it("strips DOM noise and minifies JSON while leaving primitives, null, and empty arrays", () => {
    const html = `<html><style>x{}</style><script>alert(1)</script><svg><rect /></svg><!-- hide --><p>Hi</p>\n\n\n\nend  \ndata:image/png;base64,abcd1234==</html>`;
    const json = JSON.stringify({ keep: null, empty: [], n: 1, nested: { b: 2, a: 1 } }, null, 2);
    const free = { isFree: true, mayLogOrTrain: false, explicitCacheControl: false };
    const profile = { compression: "aggressive" };
    const htmlOut = optimizeRequest(
      { messages: [{ role: "user", content: "go" }, { role: "assistant", tool_calls: [{ id: "w1", type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] }, { role: "tool", tool_call_id: "w1", content: html }] },
      free,
      { ...settings, singleToolMaxChars: 12000, olderToolMaxChars: 600, keepRecentToolMessages: 5 },
      profile,
      { blobSpilloverDir: blobDir },
    );
    const toolHtml = htmlOut.body.messages[2].content;
    assert.doesNotMatch(toolHtml, /<script/);
    assert.doesNotMatch(toolHtml, /<style/);
    assert.doesNotMatch(toolHtml, /<svg/);
    assert.doesNotMatch(toolHtml, /<!--/);
    assert.match(toolHtml, /\[image-data-removed\]/);

    const jsonOut = optimizeRequest(
      { messages: [{ role: "assistant", tool_calls: [{ id: "w2", type: "function", function: { name: "web_fetch", arguments: "{}" } }] }, { role: "tool", tool_call_id: "w2", content: json }] },
      free,
      { ...settings, singleToolMaxChars: 12000 },
      profile,
      { blobSpilloverDir: blobDir },
    );
    // JSON from a web tool is not a page, so it is left as the tool returned it.
    assert.equal(jsonOut.body.messages[1].content, json);

    const primitive = optimizeRequest(
      { messages: [{ role: "tool", content: "42" }] },
      free,
      settings,
      profile,
      { blobSpilloverDir: blobDir },
    );
    assert.equal(primitive.body.messages[0].content, "42");
  });

  it("truncates older tool output on free tiers, saves a blob, and keeps paid history immutable", () => {
    const long = "x".repeat(200);
    const messages = [
      { role: "tool", content: long },
      { role: "tool", content: "recent-one" },
      { role: "tool", content: "recent-two" },
    ];
    const free = optimizeRequest(
      { messages },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.match(free.body.messages[0].content, /truncated/);
    assert.match(free.body.messages[0].content, /blob:/);
    const blobId = /blob:([a-f0-9]+)/.exec(free.body.messages[0].content)?.[1];
    assert.equal(Boolean(blobId && fs.existsSync(path.join(blobDir, `${blobId}.txt`))), true);
    const paid = optimizeRequest(
      { messages },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(paid.body.messages[0].content.includes("truncated older tool output"), false);

    const huge = "y".repeat(120);
    const spilled = optimizeRequest(
      { messages: [{ role: "tool", content: huge }] },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.match(spilled.body.messages[0].content, /blob:[0-9a-f]+/);
    const files = fs.readdirSync(blobDir);
    assert.equal(files.length > 0, true);
  });

  it("leaves messages untouched when outputStyle is off", () => {
    const messages = [
      { role: "system", content: "Stay stable." },
      { role: "user", content: "hello" },
    ];
    const tools = [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } } }];
    const out = optimizeRequest(
      { messages, tools },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "off", outputStyle: "off" },
      { blobSpilloverDir: blobDir },
    );
    assert.deepEqual(out.body.messages, messages);
  });

  it("keeps output-style prefixes byte-identical across turns and never duplicates the line", () => {
    const provider = { isFree: false, mayLogOrTrain: false, explicitCacheControl: false };
    const tools = [
      { type: "function", function: { name: "zeta", parameters: { type: "object", properties: { b: { type: "string" } } } } },
      { type: "function", function: { name: "alpha", parameters: { type: "object", properties: { a: { type: "number" } } } } },
    ];
    for (const style of ["terse", "caveman", "minimal-code"]) {
      const line = OUTPUT_STYLE_LINES[style];
      const profile = { compression: "off", outputStyle: style };
      const turn1 = optimizeRequest(
        { messages: [{ role: "system", content: "Stay stable." }, { role: "user", content: "one" }], tools },
        provider,
        settings,
        profile,
        { blobSpilloverDir: blobDir },
      );
      const turn2 = optimizeRequest(
        {
          messages: [
            { role: "system", content: "Stay stable." },
            { role: "user", content: "one" },
            { role: "assistant", content: "ok" },
            { role: "user", content: "two" },
          ],
          tools,
        },
        provider,
        settings,
        profile,
        { blobSpilloverDir: blobDir },
      );
      const again = optimizeRequest(turn1.body, provider, settings, profile, { blobSpilloverDir: blobDir });
      assert.equal(turn1.body.messages[0].content, `Stay stable.\n${line}`);
      assert.equal(turn2.body.messages[0].content, turn1.body.messages[0].content);
      assert.equal(again.body.messages[0].content, turn1.body.messages[0].content);
      assert.equal(turn1.body.messages[0].content.split(line).length - 1, 1);
      assert.equal(JSON.stringify(turn1.body.tools), JSON.stringify(turn2.body.tools));
      const off = optimizeRequest(
        { messages: [{ role: "system", content: "Stay stable." }, { role: "user", content: "one" }], tools },
        provider,
        settings,
        { compression: "off", outputStyle: "off" },
        { blobSpilloverDir: blobDir },
      );
      assert.equal(JSON.stringify(turn1.body.tools), JSON.stringify(off.body.tools));
    }
  });

  it("adds a system message when none exists and merges cleanly without a system role", () => {
    const provider = { isFree: false, mayLogOrTrain: false, explicitCacheControl: false, supportsSystemRole: false, stripFields: [], extraBody: {}, model: "x" };
    const profile = { compression: "off", outputStyle: "terse" };
    const line = OUTPUT_STYLE_LINES.terse;
    const out = optimizeRequest(
      { messages: [{ role: "user", content: "hello" }] },
      provider,
      settings,
      profile,
      { blobSpilloverDir: blobDir },
    );
    assert.equal(out.body.messages[0].role, "system");
    assert.equal(out.body.messages[0].content, line);
    assert.equal(out.body.messages[1].content, "hello");
    const merged = prepareOpenAIBody(out.body, provider, profile);
    assert.equal(merged.messages.some((msg) => msg.role === "system"), false);
    assert.equal(merged.messages[0].role, "user");
    assert.match(merged.messages[0].content, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(merged.messages[0].content.split(line).length - 1, 1);
  });

  it("leaves code indentation untouched under light compression", () => {
    const code = "function demo() {\n    return 1;\n}\n";
    const out = optimizeRequest(
      { messages: [{ role: "tool", content: code }] },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      settings,
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(out.body.messages[0].content, code);
  });

  it("does not fold nested closing braces and still folds repeated log lines", () => {
    const code = "function a() {\n  if (x) {\n    for (;;) {\n      y();\n    }\n  }\n}\n";
    const codeOut = optimizeRequest(
      { messages: [{ role: "tool", tool_call_id: "1", content: code }] },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, singleToolMaxChars: 12000, olderToolMaxChars: 600, keepRecentToolMessages: 5 },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(codeOut.body.messages[0].content, code);

    const logs = "INFO ready\nINFO ready\nINFO ready\nok";
    const logOut = optimizeRequest(
      { messages: [{ role: "tool", content: logs }] },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, singleToolMaxChars: 12000, keepRecentToolMessages: 5 },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.match(logOut.body.messages[0].content, /\(\.\.\.repeated 3 times\)/);
  });

  it("leaves file-read output byte-identical and still slims browser tool output", () => {
    const source = "<html><script>alert(1)</script>\n\n\nkeep  \n</html>";
    const fileOut = optimizeRequest(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "f1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.html\"}" } }] },
          { role: "tool", tool_call_id: "f1", content: source },
        ],
      },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, singleToolMaxChars: 12000, keepRecentToolMessages: 5, historyTruncation: "off" },
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(fileOut.body.messages[1].content, source);

    const pageOut = optimizeRequest(
      {
        messages: [
          { role: "assistant", content: null, tool_calls: [{ id: "p1", type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "p1", content: source },
        ],
      },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, singleToolMaxChars: 12000, keepRecentToolMessages: 5, historyTruncation: "off" },
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.doesNotMatch(pageOut.body.messages[1].content, /<script/);
  });

  it("keeps multi-part tool text as separate parts", () => {
    const parts = [{ type: "text", text: "AAA" }, { type: "text", text: "BBB" }];
    const out = optimizeRequest(
      {
        messages: [
          { role: "assistant", tool_calls: [{ id: "s1", type: "function", function: { name: "shell", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "s1", content: parts },
        ],
      },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, singleToolMaxChars: 12000, keepRecentToolMessages: 5, historyTruncation: "off" },
      { compression: "light" },
      { blobSpilloverDir: blobDir },
    );
    assert.deepEqual(out.body.messages[1].content, parts);
  });

  it("keeps every parallel tool result from the latest assistant turn", () => {
    const calls = [1, 2, 3, 4].map((n) => ({ id: "p" + n, type: "function", function: { name: "shell", arguments: JSON.stringify({ n }) } }));
    const messages = [
      { role: "user", content: "run four" },
      { role: "assistant", content: null, tool_calls: calls },
      ...calls.map((call, i) => ({ role: "tool", tool_call_id: call.id, content: `result-${i}-` + "z".repeat(80) })),
    ];
    const out = optimizeRequest(
      { messages },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, historyTruncation: "free-only", olderToolMaxChars: 40, keepRecentToolMessages: 2, singleToolMaxChars: 12000 },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    const tools = out.body.messages.filter((msg) => msg.role === "tool");
    assert.equal(tools.length, 4);
    for (const msg of tools) assert.doesNotMatch(msg.content, /truncated/);
  });

  it("keeps one full copy when an identical re-read is stubbed and then swept", () => {
    const body = "file body " + "content ".repeat(60);
    const messages = [
      { role: "user", content: "read twice" },
      { role: "assistant", tool_calls: [{ id: "r1", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }] },
      { role: "tool", tool_call_id: "r1", content: body },
      { role: "assistant", tool_calls: [{ id: "r2", type: "function", function: { name: "read_file", arguments: "{\"path\":\"a.js\"}" } }] },
      { role: "tool", tool_call_id: "r2", content: body },
      { role: "assistant", tool_calls: [{ id: "r3", type: "function", function: { name: "list_dir", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "r3", content: "ok" },
    ];
    const out = optimizeRequest(
      { messages },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { ...settings, historyTruncation: "off", keepRecentToolMessages: 2, memorySweep: "free-only", singleToolMaxChars: 12000 },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    const tools = out.body.messages.filter((msg) => msg.role === "tool").map((msg) => msg.content);
    assert.equal(tools.some((text) => text === body), true);
  });

  it("strips only a leading think block and keeps later think tags and spacing", () => {
    const code = 'const re = "<think>"; keepMe(); const end = "</think>";';
    const run = (content) => optimizeRequest(
      { messages: [{ role: "user", content: "go" }, { role: "assistant", content }, { role: "user", content: "next" }] },
      { isFree: false, mayLogOrTrain: false },
      { ...settings, historyTruncation: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    ).body.messages[1].content;
    assert.equal(run(code), code);
    assert.equal(run("<think>plan</think>ok"), "ok");
    assert.equal(run("answer  "), "answer  ");
    assert.equal(run([{ type: "text", text: code }])[0].text, code);
  });

  it("cleans full HTML pages from web tools and leaves their other output untouched", () => {
    const vue = '<template>\n  <!-- card -->\n  <div class="card" style="color:red">{{ title }}</div>\n</template>\n<script>\nexport default {}\n</script>\n';
    const page = '<!doctype html><html><head><script>track()</script></head><body><div class="x" id="main">Hi</div></body></html>';
    const run = (tool, content) => optimizeRequest(
      {
        messages: [
          { role: "user", content: "go" },
          { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }] },
          { role: "tool", tool_call_id: "c1", content },
        ],
      },
      { isFree: false, mayLogOrTrain: false },
      { ...settings, historyTruncation: "off", keepRecentToolMessages: 5, singleToolMaxChars: 12000 },
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    ).body.messages[2].content;
    assert.equal(run("WebFetch", vue), vue);
    assert.equal(run("random_pick", page), page);
    const source = "<!doctype html>\n<html>\n<script>\nfunction keep() {\n  return 1;\n}\n</script>\n</html>\n";
    assert.equal(detectClipKind(source), "file");
    assert.equal(optimizeText(source, { contentKind: "auto", blobDir }).text.includes("function keep"), true);
    assert.equal(detectClipKind("<html><script>alert(1)</script><p>Hi</p></html>"), "dom");
    assert.equal(detectClipKind(null), "file");
    const cleaned = run("WebFetch", page);
    assert.doesNotMatch(cleaned, /<script/);
    assert.match(cleaned, /id="main"/);
  });

  it("classifies Read as file and leaves JSX and braces untouched", () => {
    assert.equal(classifyContentKind("Read"), "file");
    assert.equal(classifyContentKind("Bash"), "log");
    assert.equal(classifyContentKind("WebFetch"), "dom");
    assert.equal(classifyContentKind("browser_snapshot"), "dom");
    assert.equal(classifyContentKind("fetch_page"), "dom");
    assert.equal(classifyContentKind("random_pick"), "generic");
    assert.equal(classifyContentKind("pager_duty"), "generic");
    const source = "export function Card() {\n  return <div className=\"x\">{ok}</div>;\n}\n";
    const out = optimizeText(source, { contentKind: "file", blobDir });
    assert.equal(out.text, source);
  });

  it("redacts secrets in tool-call arguments for training free providers only", () => {
    const key = ["sk", "proj", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH1234"].join("-");
    const args = JSON.stringify({ path: ".env", content: `K=${key}` });
    const messages = [
      { role: "user", content: "write it" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: args } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "assistant", content: [{ type: "tool_use", id: "c2", name: "run", input: { env: { TOKEN: key } } }] },
    ];
    const run = (provider) => optimizeRequest({ messages }, provider, { ...settings, historyTruncation: "off" }, { compression: "off" }, { blobSpilloverDir: blobDir });
    const free = run({ isFree: true, mayLogOrTrain: true });
    const freeArgs = free.body.messages[1].tool_calls[0].function.arguments;
    assert.equal(freeArgs.includes(key), false);
    assert.equal(JSON.parse(freeArgs).path, ".env");
    assert.equal(JSON.stringify(free.body.messages[3]).includes(key), false);
    assert.equal(free.cuts.secrets >= 2, true);
    const paid = run({ isFree: false, mayLogOrTrain: false });
    assert.equal(paid.body.messages[1].tool_calls[0].function.arguments, args);
  });

  it("redacts object tool arguments, top-level system, object content, and reasoning on training free providers", () => {
    const key = ["sk", "proj", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH1234"].join("-");
    const body = {
      system: `token ${key}`,
      messages: [
        { role: "user", content: { text: `object content ${key}` } },
        {
          role: "assistant",
          content: null,
          reasoning: `thinking about ${key}`,
          reasoning_content: `hidden ${key}`,
          tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: { content: `K=${key}`, nested: { token: key } } } }],
        },
        { role: "tool", tool_call_id: "c1", content: "ok" },
        { role: "assistant", content: null, function_call: { name: "write_file", arguments: { content: `legacy ${key}` } } },
      ],
    };
    const run = (provider) => optimizeRequest(body, provider, { ...settings, historyTruncation: "off" }, { compression: "off" }, { blobSpilloverDir: blobDir });
    const free = run({ isFree: true, mayLogOrTrain: true });
    const serialized = JSON.stringify(free.body);
    assert.equal(serialized.includes(key), false);
    assert.equal(free.body.system.includes("[REDACTED_SECRET]"), true);
    assert.equal(free.body.messages[0].content.text.includes("[REDACTED_SECRET]"), true);
    assert.equal(typeof free.body.messages[1].tool_calls[0].function.arguments, "object");
    assert.equal(free.body.messages[1].tool_calls[0].function.arguments.content.includes("[REDACTED_SECRET]"), true);
    assert.equal(free.body.messages[1].tool_calls[0].function.arguments.nested.token, "[REDACTED_SECRET]");
    assert.equal(free.body.messages[1].reasoning.includes("[REDACTED_SECRET]"), true);
    assert.equal(Object.hasOwn(free.body.messages[1], "reasoning_content"), false);
    assert.equal(typeof free.body.messages[3].function_call.arguments, "object");
    assert.equal(free.body.messages[3].function_call.arguments.content.includes("[REDACTED_SECRET]"), true);
    assert.equal(free.cuts.secrets >= 4, true);

    const lead = applyLeadTransforms(body, { isFree: true, mayLogOrTrain: true }, { ...settings, historyTruncation: "off" }, { compression: "off" });
    assert.equal(lead.body.messages[1].reasoning_content.includes(key), false);
    assert.equal(lead.body.messages[1].reasoning_content.includes("[REDACTED_SECRET]"), true);

    const paid = run({ isFree: false, mayLogOrTrain: false });
    assert.equal(paid.body.system, body.system);
    assert.equal(paid.body.messages[0].content.text, body.messages[0].content.text);
    assert.deepEqual(paid.body.messages[1].tool_calls[0].function.arguments, body.messages[1].tool_calls[0].function.arguments);
    assert.equal(paid.body.messages[1].reasoning, body.messages[1].reasoning);

    const loggingOff = run({ isFree: true, mayLogOrTrain: false });
    assert.equal(JSON.stringify(loggingOff.body).includes(key), true);

    const missing = applyLeadTransforms(
      { messages: [{ role: "user", content: null }, { role: "assistant", content: { type: "text" }, tool_calls: [{ id: "c2", type: "function", function: { name: "noop", arguments: null } }] }] },
      { isFree: true, mayLogOrTrain: true },
      { ...settings, historyTruncation: "off" },
      { compression: "off" },
    );
    assert.equal(missing.body.messages[0].content, null);
    assert.deepEqual(missing.body.messages[1].content, { type: "text" });
    assert.equal(missing.body.messages[1].tool_calls[0].function.arguments, null);
  });

  it("saves redacted blobs when redaction is on and raw blobs otherwise", () => {
    const key = ["sk", "proj", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH1234"].join("-");
    const blobText = (id) => fs.readFileSync(path.join(blobDir, `${id}.txt`), "utf8");
    const rows = Array.from({ length: 400 }, (_, i) => `row ${i} value ${i * 7919}`).join("\n");
    const long = `token ${key}\n${rows}`;

    const clipped = optimizeText(long, { contentKind: "log", blobDir, maxChars: 500 });
    assert.equal(blobText(clipped.blobId).includes(key), false);
    const raw = optimizeText(long, { contentKind: "log", blobDir, maxChars: 500, redact: false });
    assert.equal(blobText(raw.blobId).includes(key), true);
    const challenge = optimizeText(`<html><body>Just a moment... cf-browser-verification ${key}</body></html>`, { contentKind: "dom", blobDir });
    const challengeId = challenge.text.match(/blob:([0-9a-f]{16})/)?.[1];
    assert.equal(Boolean(challengeId), true);
    assert.equal(blobText(challengeId).includes(key), false);

    const messages = [
      { role: "user", content: "run" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: long },
      { role: "assistant", content: "done" },
      { role: "user", content: "again" },
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "run_command", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c2", content: "short" },
    ];
    const spillId = (result) => JSON.stringify(result.body).match(/blob:([0-9a-f]{16}|sizing)/)?.[1];
    const freeSettings = { ...settings, olderToolMaxChars: 300, keepRecentToolMessages: 1 };
    const free = optimizeRequest({ messages }, { isFree: true, mayLogOrTrain: true }, freeSettings, { compression: "aggressive" }, { blobSpilloverDir: blobDir });
    assert.equal(blobText(spillId(free)).includes(key), false);
    const paid = optimizeRequest({ messages }, { isFree: false, mayLogOrTrain: false }, { ...freeSettings, historyTruncation: "always" }, { compression: "aggressive" }, { blobSpilloverDir: blobDir });
    assert.equal(blobText(spillId(paid)).includes(key), true);
  });
});
