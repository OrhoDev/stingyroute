import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { optimizeRequest, optimizeText, classifyContentKind } from "../src/optimizer.js";
import {
  applySchemaDiet,
  buildPrefixAnatomy,
  dedupeSystemText,
  filterToolsForProfile,
  packJsonTables,
  pruneToolsDynamically,
  stripHtmlAttributeNoise,
  trimOlderNarration,
} from "../src/prefix-diet.js";
import { mergeEditableConfig } from "../src/config.js";

describe("v1.4 prefix diet", () => {
  let blobDir;
  before(() => {
    blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-v14-"));
  });
  after(() => {
    fs.rmSync(blobDir, { recursive: true, force: true });
  });

  it("builds prefix anatomy without prompt text or secrets", () => {
    const anatomy = buildPrefixAnatomy({
      messages: [
        { role: "system", content: "# Rules\nKeep sk-abcdefghijklmnopqrstuvwxyz out.\n\n## Tools\nUse them." },
        { role: "user", content: "hello" },
      ],
      tools: [
        { type: "function", function: { name: "github_create_issue", description: "x".repeat(40), parameters: { type: "object" } } },
        { type: "function", function: { name: "github_list_repos", description: "y", parameters: { type: "object" } } },
        { type: "function", function: { name: "browser_open", description: "z", parameters: { type: "object" } } },
      ],
    });
    assert.equal(anatomy.toolsCount, 3);
    assert.equal(anatomy.systemTokens > 0, true);
    assert.equal(anatomy.toolsTokens > 0, true);
    assert.equal(anatomy.messagesTokens > 0, true);
    assert.equal(anatomy.groups.some((group) => group.prefix === "github_*" && group.count === 2), true);
    assert.equal(anatomy.topTools.length <= 10, true);
    assert.equal(anatomy.systemSections.length <= 8, true);
    assert.equal(JSON.stringify(anatomy).includes("sk-abcdefghijklmnopqrstuvwxyz"), false);
    assert.equal(JSON.stringify(anatomy).includes("Keep "), false);
  });

  it("diets schemas without renaming user properties and stays byte-identical", () => {
    const tools = [
      {
        type: "function",
        function: {
          name: "save",
          description: "Store a record. One of: a, b, c",
          strict: true,
          parameters: {
            $schema: "https://json-schema.org/draft/2020-12/schema",
            title: "Save",
            examples: [{ title: "nope" }],
            type: "object",
            properties: {
              title: { type: "string", description: "A very long description that should be trimmed at a word boundary because it keeps going past the limit for this schema diet check and still continues with extra words after that." },
              examples: { type: "string" },
              strict: { type: "boolean" },
              mode: { type: "string", enum: ["a", "b", "c"], description: "Pick one. One of: a, b, c" },
            },
          },
        },
      },
    ];
    const first = applySchemaDiet(tools, { compression: "aggressive" }, {});
    const second = applySchemaDiet(tools, { compression: "aggressive" }, {});
    assert.equal(JSON.stringify(first.tools), JSON.stringify(second.tools));
    const schema = first.tools[0].function.parameters;
    assert.equal(schema.$schema, undefined);
    assert.equal(schema.title, undefined);
    assert.equal(schema.examples, undefined);
    assert.equal(schema.properties.title.type, "string");
    assert.equal(schema.properties.examples.type, "string");
    assert.equal(schema.properties.strict.type, "boolean");
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.title.description.endsWith("…"), true);
    assert.doesNotMatch(schema.properties.mode.description, /One of: a, b, c/);
    assert.deepEqual(schema.properties.mode.enum, ["a", "b", "c"]);
    const light = applySchemaDiet(tools, { compression: "light" }, {});
    assert.equal(light.tools[0].function.parameters.title, "Save");
  });

  it("filters tools by glob while keeping historical tool calls, and skips paid dynamic pruning", () => {
    const tools = ["browser_open", "github_sync", "read_file", "sql_query"].map((name) => ({ type: "function", function: { name, parameters: { type: "object" } } }));
    const messages = [{ role: "assistant", tool_calls: [{ id: "1", type: "function", function: { name: "github_sync", arguments: "{}" } }] }];
    const filtered = filterToolsForProfile(tools, { includeTools: ["browser_*", "read_*"], excludeTools: ["github_*"] }, messages);
    assert.deepEqual(filtered.tools.map((tool) => tool.function.name).sort(), ["browser_open", "github_sync", "read_file"]);
    const many = Array.from({ length: 10 }, (_, i) => ({ type: "function", function: { name: `tool_${i}`, description: `does thing ${i}` } }));
    const paid = pruneToolsDynamically(many, { dynamicToolPruning: "free-only" }, { isFree: false }, [{ role: "user", content: "hello" }]);
    assert.equal(paid.tools.length, 10);
    const free = pruneToolsDynamically(many, { dynamicToolPruning: "free-only" }, { isFree: true }, [{ role: "user", content: "please use tool_1 now" }]);
    assert.equal(free.tools.length < 10, true);
    assert.equal(free.tools.some((tool) => tool.function.name === "tool_1"), true);
  });

  it("deep-cleans DOM text and leaves file-mode HTML untouched", () => {
    const html = `<a class="btn" style="color:red" data-track="1" href="https://example.com/x?utm_source=ad&page=2&q=hi" aria-label="Go" name="go" role="link">Hi</a>`;
    const dom = optimizeText(html, { contentKind: "dom", compression: "aggressive", redact: false });
    assert.doesNotMatch(dom.text, /utm_source/);
    assert.match(dom.text, /page=2/);
    assert.match(dom.text, /q=hi/);
    assert.doesNotMatch(dom.text, /class=/);
    assert.doesNotMatch(dom.text, /style=/);
    assert.doesNotMatch(dom.text, /data-track/);
    assert.match(dom.text, /href=/);
    assert.match(dom.text, /aria-label=/);
    const file = optimizeText(html, { contentKind: "file", compression: "aggressive", redact: false });
    assert.equal(file.text, html);
    const challenge = `Just a moment...\ncf-browser-verification\nEnable JavaScript and cookies to continue`;
    const blocked = optimizeText(challenge, { contentKind: "dom", blobDir, redact: false });
    assert.match(blocked.text, /Blocked by bot challenge/);
    assert.match(blocked.text, /blob:[0-9a-f]{16}/);
    assert.equal(classifyContentKind("Read"), "file");
  });

  it("packs uniform JSON tables losslessly and skips file mode", () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ id: i, name: `item-${i}`, ok: true, note: null }));
    const packed = packJsonTables(JSON.stringify(rows));
    assert.match(packed.text, /"_table"/);
    const parsed = JSON.parse(packed.text);
    assert.deepEqual(parsed._rows[0], [0, "item-0", null, true]);
    const small = packJsonTables(JSON.stringify(rows.slice(0, 2)));
    assert.equal(small.text.includes("_table"), false);
    const file = optimizeText(JSON.stringify(rows, null, 2), { contentKind: "file", redact: false });
    assert.equal(file.text, JSON.stringify(rows, null, 2));
  });

  it("dedupes system paragraphs outside fences and immutable blocks", () => {
    const para = "This standing instruction is intentionally longer than eighty characters so the duplicate cleaner will drop the later copy.";
    const text = `${para}\n\n${para}\n\n\`\`\`\n${para}\n\`\`\`\n\n<!-- immutable -->\n${para}\n<!-- /immutable -->\n\n=====\n=====`;
    const once = dedupeSystemText(text);
    const twice = dedupeSystemText(once.text);
    assert.equal(once.text, twice.text);
    assert.equal(once.text.split(para).length - 1, 3);
    assert.match(once.text, /```/);
    assert.match(once.text, /immutable/);
  });

  it("trims older free-tier tool narration and leaves paid, recent, and final answers alone", () => {
    const prose = "I will inspect the repository carefully and then explain every finding in a long paragraph that is definitely more than two hundred and twenty characters long so the trimmer has something verbose to shorten. Extra sentence follows.";
    const messages = [
      { role: "assistant", content: prose, tool_calls: [{ id: "1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", content: "old" },
      { role: "assistant", content: prose, tool_calls: [{ id: "2", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "2", content: "new" },
      { role: "assistant", content: prose },
    ];
    const free = trimOlderNarration(messages, { isFree: true }, { keepRecentToolMessages: 1, memorySweep: "free-only" });
    assert.equal(free.messages[0].content.length < prose.length, true);
    assert.equal(free.messages[0].tool_calls[0].function.name, "read_file");
    assert.equal(free.messages[2].content, prose);
    assert.equal(free.messages[4].content, prose);
    const paid = trimOlderNarration(messages, { isFree: false }, { keepRecentToolMessages: 1, memorySweep: "free-only" });
    assert.equal(paid.messages[0].content, prose);
  });

  it("validates tool filter settings and rejects bad values", () => {
    const live = {
      settings: { historyTruncation: "free-only", memorySweep: "free-only", keepRecentToolMessages: 2, olderToolMaxChars: 600, singleToolMaxChars: 12000, loopThreshold: 3 },
      profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"], dailyBudgetUsd: 1 } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", inputCostPer1M: 1, outputCostPer1M: 1 }],
      runtime: { dailyBudgetDefault: 1 },
    };
    const ok = mergeEditableConfig(live, {
      settings: { schemaMaxDescChars: 160 },
      profiles: { auto: { compression: "aggressive", outputStyle: "off", waterfall: ["mock"], includeTools: ["browser_*"], excludeTools: ["sql_*"], dynamicToolPruning: "free-only" } },
    });
    assert.equal(ok.settings.schemaMaxDescChars, 160);
    assert.deepEqual(ok.profiles.auto.includeTools, ["browser_*"]);
    assert.throws(() => mergeEditableConfig(live, { profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"], dynamicToolPruning: "always" } } }), /dynamicToolPruning/);
    assert.throws(() => mergeEditableConfig(live, { profiles: { auto: { compression: "off", outputStyle: "off", waterfall: ["mock"], includeTools: "browser_*" } } }), /includeTools/);
    assert.throws(() => mergeEditableConfig(live, { settings: { schemaMaxDescChars: -1 } }), /schemaMaxDescChars/);
  });

  it("keeps file tool output byte-identical through optimizeRequest", () => {
    const source = `<div class="card" style="x">https://example.com/?utm_source=1&id=9</div>`;
    const out = optimizeRequest(
      {
        messages: [
          { role: "assistant", tool_calls: [{ id: "f1", type: "function", function: { name: "Read", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "f1", content: source },
        ],
      },
      { isFree: true, mayLogOrTrain: false },
      { historyTruncation: "off", keepRecentToolMessages: 5 },
      { compression: "aggressive" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(out.body.messages[1].content, source);
  });

  it("cleans long space runs and unclosed tags in linear time", () => {
    let started = Date.now();
    optimizeText("<html><body><p>x" + " ".repeat(60000) + "z</p></body></html>", { contentKind: "dom", blobDir });
    assert.equal(Date.now() - started < 1000, true);
    started = Date.now();
    stripHtmlAttributeNoise("<a".repeat(100000));
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(optimizeText("<html><body>a   \nb</body></html>", { contentKind: "dom", blobDir }).text, "<html><body>a\nb</body></html>");
    assert.equal(stripHtmlAttributeNoise('<div class="x" style="y" id="keep">'), '<div id="keep">');
  });
});
