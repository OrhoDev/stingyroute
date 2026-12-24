import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  alignTools,
  classifyContentKind,
  dedupTailMessages,
  optimizeRequest,
  protectedToolIndexes,
  sortKeysDeep,
} from "../src/optimizer.js";
import { applySchemaDiet, compactSchemaNode, packJsonTables } from "../src/prefix-diet.js";
import { sameToolTarget, sweepWorkingMemory } from "../src/memory-sweep.js";
import { parseMemoryFile, runCleanMemory } from "../src/clean-memory.js";
import { resetMemoryForTests, resetPrefixCache, setStatePath } from "../src/state.js";

function own(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function ownValue(obj, key) {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function protoPair() {
  return {
    safe: JSON.parse('{"cmd":"go","__proto__":{"mode":"safe"}}'),
    destroy: JSON.parse('{"cmd":"go","__proto__":{"mode":"destroy"}}'),
  };
}

function call(id, name, args) {
  const raw = typeof args === "string" ? args : JSON.stringify(args);
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: raw } }],
  };
}

function tool(id, content, extra = {}) {
  return { role: "tool", tool_call_id: id, content, ...extra };
}

describe("fix-wave2 optimizer", () => {
  let dir;
  let blobDir;
  let home;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-wave2-"));
    blobDir = path.join(dir, "blobs");
    home = path.join(dir, "home");
    fs.mkdirSync(blobDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    process.env.STINGYROUTE_HOME = home;
    setStatePath(path.join(home, "state.json"));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    resetMemoryForTests();
    resetPrefixCache();
  });

  it("H12 keeps own __proto__ keys distinct through sortKeysDeep, alignTools, schema diet, and sameToolTarget", () => {
    const { safe, destroy } = protoPair();
    assert.equal(own(safe, "__proto__"), true);
    assert.equal(own(destroy, "__proto__"), true);

    const sortedSafe = sortKeysDeep(safe);
    const sortedDestroy = sortKeysDeep(destroy);
    assert.equal(own(sortedSafe, "__proto__"), true);
    assert.equal(own(sortedDestroy, "__proto__"), true);
    assert.equal(ownValue(sortedSafe, "__proto__").mode, "safe");
    assert.equal(ownValue(sortedDestroy, "__proto__").mode, "destroy");
    assert.notEqual(JSON.stringify(sortedSafe), JSON.stringify(sortedDestroy));

    const schema = JSON.parse(
      '{"type":"object","properties":{"cmd":{"type":"string"},"__proto__":{"type":"string","description":"mode flag"}}}',
    );
    const tools = [
      {
        type: "function",
        function: { name: "zeta", parameters: schema },
      },
      {
        type: "function",
        name: "alpha",
        parameters: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"number"}}}'),
      },
    ];
    const aligned = alignTools(tools);
    const zeta = aligned.find((item) => (item.function?.name || item.name) === "zeta");
    const alpha = aligned.find((item) => (item.function?.name || item.name) === "alpha");
    assert.equal(own(zeta.function.parameters.properties, "__proto__"), true);
    assert.equal(zeta.function.parameters.properties.__proto__?.type || ownValue(zeta.function.parameters.properties, "__proto__").type, "string");
    assert.equal(own(alpha.parameters.properties, "__proto__"), true);
    assert.equal(ownValue(alpha.parameters.properties, "__proto__").type, "number");

    const diet = applySchemaDiet(
      [{ type: "function", function: { name: "run", parameters: schema } }],
      { compression: "aggressive" },
      {},
    );
    assert.equal(own(diet.tools[0].function.parameters.properties, "__proto__"), true);
    assert.equal(ownValue(diet.tools[0].function.parameters.properties, "__proto__").type, "string");

    const compacted = compactSchemaNode(schema, { schemaMaxDescChars: 160 });
    assert.equal(own(compacted.properties, "__proto__"), true);

    const optimized = optimizeRequest(
      { messages: [{ role: "user", content: "go" }], tools },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      { historyTruncation: "off", memorySweep: "off", keepRecentToolMessages: 2 },
      { compression: "off" },
      { blobSpilloverDir: blobDir, writeBlobs: false },
    );
    const sentZeta = optimized.body.tools.find((item) => (item.function?.name || item.name) === "zeta");
    assert.equal(own(sentZeta.function.parameters.properties, "__proto__"), true);
    assert.equal(JSON.stringify(sentZeta.function.parameters.properties).includes('"__proto__"'), true);

    assert.equal(
      sameToolTarget(
        { name: "run", arguments: '{"cmd":"go","__proto__":{"mode":"safe"}}' },
        { name: "run", arguments: '{"cmd":"go","__proto__":{"mode":"destroy"}}' },
      ),
      false,
    );
    assert.equal(
      sameToolTarget(
        { name: "run", arguments: '{"cmd":"go","__proto__":{"mode":"safe"}}' },
        { name: "run", arguments: '{"__proto__":{"mode":"safe"},"cmd":"go"}' },
      ),
      true,
    );

    const protoPack = '{"__proto__":{"a":1},"rows":[{"n":"a"},{"n":"b"},{"n":"c"},{"n":"d"},{"n":"e"},{"n":"f"}]}';
    assert.equal(packJsonTables(protoPack).text, protoPack);
  });

  it("H13 does not supersede a good snapshot with empty or whitespace-only newer output", () => {
    const full = "FULL FILE CONTENTS HERE";
    for (const newer of ["", " \n", "\n\t  "]) {
      const messages = [
        call("c1", "read_file", { path: "a.js" }),
        tool("c1", full),
        call("c2", "read_file", { path: "a.js" }),
        tool("c2", newer),
        tool("keep1", "recent-a"),
        tool("keep2", "recent-b"),
      ];
      const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
      assert.equal(swept.messages[1].content, full);
      assert.equal(swept.memorySupersededCount, 0);
    }
  });

  it("H14 treats ~~~ fences as fences so Rules stay protected through --merge --apply", async () => {
    const text = [
      "## Rules",
      "- keep me",
      "~~~",
      "# not a heading",
      "- still rules?",
      "~~~",
      "- after rules fence",
      "",
      "## Scratch",
      "- temporary note",
      "",
    ].join("\n");
    const parsed = parseMemoryFile(text);
    const still = parsed.entries.find((entry) => entry.text.includes("still rules?"));
    const afterFence = parsed.entries.find((entry) => entry.text.includes("after rules fence"));
    const keep = parsed.entries.find((entry) => entry.text.includes("keep me"));
    assert.equal(keep.protected, true);
    assert.equal(still.protected, true);
    assert.equal(afterFence.protected, true);

    const file = path.join(dir, "tilde-rules.md");
    fs.writeFileSync(file, text);
    const result = await runCleanMemory({
      file,
      merge: true,
      apply: true,
      yes: true,
      mergeFn: async () => "- REWRITTEN SCRATCH",
    });
    const next = fs.readFileSync(file, "utf8");
    assert.equal(result.wrote, true);
    assert.match(next, /- keep me/);
    assert.match(next, /- still rules\?/);
    assert.match(next, /- after rules fence/);
    assert.match(next, /# not a heading/);
    assert.match(next, /- REWRITTEN SCRATCH/);
    assert.equal(next.includes("- temporary note"), false);
  });

  it("M21 protectedToolIndexes(..., 0) protects no tool results", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "tool", tool_call_id: "a", content: "one" },
      { role: "tool", tool_call_id: "b", content: "two" },
      { role: "tool", tool_call_id: "c", content: "three" },
    ];
    const none = protectedToolIndexes(messages, 0);
    assert.equal(none.size, 0);
    assert.deepEqual([...protectedToolIndexes(messages, 2)].sort((a, b) => a - b), [2, 3]);

    const long = "x".repeat(80);
    const optimized = optimizeRequest(
      {
        messages: [
          { role: "tool", content: long },
          { role: "tool", content: "recent" },
        ],
      },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      {
        historyTruncation: "always",
        olderToolMaxChars: 20,
        singleToolMaxChars: 12000,
        keepRecentToolMessages: 0,
        memorySweep: "off",
      },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    assert.match(String(optimized.body.messages[0].content), /\[truncated older tool output/);
  });

  it("M22 classifies file tools on whole words and ignores profile/credit/overwrite/different", () => {
    assert.equal(classifyContentKind("Read"), "file");
    assert.equal(classifyContentKind("cat"), "file");
    assert.equal(classifyContentKind("read_file"), "file");
    assert.equal(classifyContentKind("writeFile"), "file");
    assert.equal(classifyContentKind("Bash"), "log");
    assert.notEqual(classifyContentKind("browser_profile"), "file");
    assert.notEqual(classifyContentKind("page_profile"), "file");
    assert.notEqual(classifyContentKind("credit"), "file");
    assert.notEqual(classifyContentKind("overwrite"), "file");
    assert.notEqual(classifyContentKind("different"), "file");
    assert.equal(classifyContentKind("browser_profile"), "dom");
    assert.equal(classifyContentKind("page_profile"), "dom");
  });

  it("M23 preserves __proto__ in cache_control stripping and keeps caller cache marks when allowed", () => {
    const payload = JSON.parse('{"note":"keep","__proto__":{"mode":"safe"}}');
    const stripped = optimizeRequest(
      {
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "hello", extra: payload, cache_control: { type: "ephemeral" } }],
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: "run",
              parameters: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}'),
            },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      { historyTruncation: "off", memorySweep: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir, writeBlobs: false },
    );
    const part = stripped.body.messages[0].content[0];
    assert.equal(part.cache_control, undefined);
    assert.equal(stripped.body.tools[0].cache_control, undefined);
    assert.equal(own(part.extra, "__proto__"), true);
    assert.equal(ownValue(part.extra, "__proto__").mode, "safe");
    assert.equal(own(stripped.body.tools[0].function.parameters.properties, "__proto__"), true);

    const kept = optimizeRequest(
      {
        messages: [
          {
            role: "system",
            content: [{ type: "text", text: "short", cache_control: { type: "ephemeral" } }],
          },
          { role: "user", content: "hi" },
        ],
        tools: [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object" } },
            cache_control: { type: "ephemeral" },
          },
        ],
      },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: true, minCacheTokens: 1024 },
      { historyTruncation: "off", memorySweep: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir, writeBlobs: false, observePrefix: false },
    );
    assert.equal(kept.body.messages[0].content[0].cache_control.type, "ephemeral");
    assert.equal(kept.body.tools[0].cache_control.type, "ephemeral");
    assert.equal(kept.body.messages[1].cache_control, undefined);
    assert.equal(kept.cacheControlAttached, false);
  });

  it("L17 still dedups identical tool results that merely mention [truncated manually]", () => {
    const payload = `Note: [truncated manually]\n${"row of tool output ".repeat(30)}`;
    assert.equal(payload.length >= 400, true);
    const deduped = dedupTailMessages([
      { role: "tool", content: payload },
      { role: "user", content: "again" },
      { role: "tool", content: payload },
    ]);
    assert.equal(deduped.messages[0].content, payload);
    assert.match(String(deduped.messages[2].content), /\[Unchanged from earlier turn #0/);

    const stub = `${"y".repeat(400)}\n[truncated]`;
    const skipped = dedupTailMessages([
      { role: "tool", content: stub },
      { role: "tool", content: stub },
    ]);
    assert.equal(skipped.messages[1].content, stub);
  });

  it("L18 rejects merge replies whose finish_reason is missing or null", async () => {
    const file = path.join(dir, "merge-finish.md");
    fs.writeFileSync(file, "# Notes\n\n- alpha\n- beta\n");

    await assert.rejects(
      () =>
        runCleanMemory({
          file,
          merge: true,
          mergeFn: async () => ({
            choices: [{ message: { role: "assistant", content: "- merged" }, finish_reason: null }],
          }),
        }),
      /finish_reason/,
    );

    await assert.rejects(
      () =>
        runCleanMemory({
          file,
          merge: true,
          mergeFn: async () => ({
            choices: [{ message: { role: "assistant", content: "- merged" } }],
          }),
        }),
      /finish_reason/,
    );

    const ok = await runCleanMemory({
      file,
      merge: true,
      mergeFn: async () => ({
        choices: [{ message: { role: "assistant", content: "- merged" }, finish_reason: "stop" }],
      }),
    });
    assert.match(ok.nextText, /- merged/);

    const textOk = await runCleanMemory({
      file,
      merge: true,
      mergeFn: async (chunk) => chunk.replace("alpha", "alpha-tight"),
    });
    assert.match(textOk.nextText, /alpha-tight/);
  });

  it("L19 does not hide a later Rules heading behind an unclosed fence", async () => {
    const text = ["## Notes", "- mutable item", "", "~~~", "not actually fenced", "# Rules", "- keep this rule", ""].join("\n");
    const parsed = parseMemoryFile(text);
    const rule = parsed.entries.find((entry) => entry.text.includes("keep this rule"));
    const mutable = parsed.entries.find((entry) => entry.text.includes("mutable item"));
    assert.equal(rule.protected, true);
    assert.equal(mutable.protected, false);

    const file = path.join(dir, "unclosed-fence.md");
    fs.writeFileSync(file, text);
    await runCleanMemory({
      file,
      merge: true,
      apply: true,
      yes: true,
      mergeFn: async () => "- REWRITTEN",
    });
    const next = fs.readFileSync(file, "utf8");
    assert.match(next, /# Rules/);
    assert.match(next, /- keep this rule/);
    assert.match(next, /- REWRITTEN/);
    assert.equal(next.includes("- mutable item"), false);
  });
});
