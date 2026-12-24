import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { optimizeRequest } from "../src/optimizer.js";
import { isFailedToolOutput, sweepWorkingMemory } from "../src/memory-sweep.js";

function call(id, name, args) {
  return {
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  };
}

function tool(id, content, extra = {}) {
  return { role: "tool", tool_call_id: id, content, ...extra };
}

describe("working-memory sweep", () => {
  let blobDir;

  before(() => {
    blobDir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-sweep-"));
  });

  after(() => {
    fs.rmSync(blobDir, { recursive: true, force: true });
  });

  it("supersedes an older identical tool_name + args snapshot and archives a blob", () => {
    const first = "file snapshot one\n" + "a".repeat(80);
    const second = "file snapshot two\n" + "b".repeat(80);
    const messages = [
      { role: "system", content: "Keep these standing rules." },
      call("c1", "read_file", { path: "src/app.js", start_line: 1, end_line: 50 }),
      tool("c1", first),
      call("c2", "read_file", { path: "src/app.js", start_line: 1, end_line: 50 }),
      tool("c2", second),
      tool("c3", "recent-a"),
      tool("c4", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[0].content, "Keep these standing rules.");
    assert.match(swept.messages[2].content, /\[Superseded by later identical call to read_file — blob:[0-9a-f]{16}\]/);
    assert.equal(swept.messages[4].content, second);
    assert.equal(swept.memorySupersededCount, 1);
    const hash = swept.messages[2].content.match(/blob:([0-9a-f]{16})/)[1];
    assert.equal(fs.readFileSync(path.join(blobDir, `${hash}.txt`), "utf8"), first);
  });

  it("does not supersede different line ranges or read vs edit", () => {
    const messages = [
      call("c1", "read_file", { path: "src/app.js", start_line: 1, end_line: 50 }),
      tool("c1", "lines 1-50"),
      call("c2", "read_file", { path: "src/app.js", start_line: 51, end_line: 120 }),
      tool("c2", "lines 51-120"),
      call("c3", "edit_file", { path: "src/app.js", start_line: 1, end_line: 50 }),
      tool("c3", "edited"),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].content, "lines 1-50");
    assert.equal(swept.messages[3].content, "lines 51-120");
    assert.equal(swept.messages[5].content, "edited");
    assert.equal(swept.memorySupersededCount, 0);
  });

  it("does not collapse a successful read_file that merely contains error text", () => {
    const body = '{\n  "content": "Traceback (most recent call last):\\n  \\"error\\": \\"nope\\""\n}';
    assert.equal(isFailedToolOutput({ role: "tool", content: body }), false);
    const messages = [
      call("c1", "read_file", { path: "log.txt" }),
      tool("c1", body),
      call("c2", "read_file", { path: "other.txt" }),
      tool("c2", "Error: this is a later different file"),
      call("c3", "read_file", { path: "done.txt" }),
      tool("c3", "ok"),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].content, body);
    assert.equal(swept.memoryErrorsCollapsedCount, 0);
  });

  it("collapses real failure envelopes and keeps tool_call_id linkage", () => {
    const messages = [
      call("c1", "run_cmd", { cmd: "npm test", attempt: 1 }),
      tool("c1", "Error: command failed", { is_error: true }),
      call("c2", "run_cmd", { cmd: "npm test", attempt: 2 }),
      tool("c2", '{"error":"still failing"}'),
      call("c3", "run_cmd", { cmd: "npm test", attempt: 3 }),
      tool("c3", "ok"),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].tool_call_id, "c1");
    assert.equal(swept.messages[3].tool_call_id, "c2");
    assert.match(swept.messages[1].content, /\[Resolved failed attempt #1: Error: command failed — blob:[0-9a-f]{16}\]/);
    assert.match(swept.messages[3].content, /\[Resolved failed attempt #2:/);
    assert.equal(swept.messages[5].content, "ok");
    assert.equal(swept.memoryErrorsCollapsedCount, 2);
  });

  it("skips paid sweeps below compactAtTokens and never edits system messages", () => {
    const messages = [
      { role: "system", content: "IMMUTABLE SYSTEM RULE" },
      call("c1", "read_file", { path: "a.js" }),
      tool("c1", "old snapshot " + "x".repeat(40)),
      call("c2", "read_file", { path: "a.js" }),
      tool("c2", "new snapshot " + "y".repeat(40)),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const paid = optimizeRequest(
      { messages },
      { isFree: false, mayLogOrTrain: false, explicitCacheControl: false },
      { memorySweep: "milestone", compactAtTokens: 80000, keepRecentToolMessages: 2, historyTruncation: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(paid.body.messages[0].content, "IMMUTABLE SYSTEM RULE");
    assert.equal(paid.body.messages[2].content, messages[2].content);
    assert.equal(paid.cuts.memorySupersededCount, 0);

    const free = optimizeRequest(
      { messages },
      { isFree: true, mayLogOrTrain: false, explicitCacheControl: false },
      { memorySweep: "free-only", keepRecentToolMessages: 2, historyTruncation: "off" },
      { compression: "off" },
      { blobSpilloverDir: blobDir },
    );
    assert.equal(free.body.messages[0].content, "IMMUTABLE SYSTEM RULE");
    assert.match(free.body.messages[2].content, /Superseded by later identical call to read_file/);
  });

  it("does not supersede a successful call with a later call that only shares a URL", () => {
    const messages = [
      call("c1", "http_request", { url: "http://h/api", method: "GET" }),
      tool("c1", "GET BODY the data"),
      call("c2", "http_request", { url: "http://h/api", method: "DELETE" }),
      tool("c2", "Error: forbidden", { is_error: true }),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].content, "GET BODY the data");
    assert.equal(swept.memorySupersededCount, 0);
  });

  it("does not supersede a successful result with a later identical call that failed", () => {
    const messages = [
      call("c1", "read_file", { path: "a.js" }),
      tool("c1", "full file contents"),
      call("c2", "read_file", { path: "a.js" }),
      tool("c2", "Error: busy", { is_error: true }),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].content, "full file contents");
    assert.equal(swept.memorySupersededCount, 0);
  });

  it("does not collapse failed attempts that targeted different files", () => {
    const messages = [
      call("c1", "read_file", { path: "a.js" }),
      tool("c1", "Error: missing a", { is_error: true }),
      call("c2", "read_file", { path: "b.js" }),
      tool("c2", "Error: missing b", { is_error: true }),
      call("c3", "read_file", { path: "c.js" }),
      tool("c3", "ok"),
      tool("keep1", "recent-a"),
      tool("keep2", "recent-b"),
    ];
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
    assert.equal(swept.messages[1].content, "Error: missing a");
    assert.equal(swept.messages[3].content, "Error: missing b");
    assert.equal(swept.memoryErrorsCollapsedCount, 0);
  });

  const repeatedReads = (files) => {
    const messages = [{ role: "user", content: "read them" }];
    for (const file of files) {
      messages.push(call("call_0", "read_file", { path: file }), tool("call_0", `contents of ${file} ` + "x".repeat(200)));
    }
    messages.push(tool("keep1", "recent-a"), tool("keep2", "recent-b"));
    return sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 2 });
  };

  it("keeps every result when a client reuses one call ID for different files", () => {
    const swept = repeatedReads(["a.js", "b.js", "c.js", "d.js"]);
    for (const index of [2, 4, 6, 8]) assert.match(swept.messages[index].content, /^contents of [a-d]\.js/);
    assert.equal(swept.memorySupersededCount, 0);
  });

  it("still supersedes an older read of the same file when the call ID is reused", () => {
    const swept = repeatedReads(["a.js", "a.js", "a.js"]);
    assert.match(swept.messages[2].content, /Superseded by later identical call/);
    assert.match(swept.messages[4].content, /Superseded by later identical call/);
    assert.match(swept.messages[6].content, /^contents of a\.js/);
  });

  it("skips blob writes during sizing and keeps image parts when replacing older output", () => {
    const before = fs.readdirSync(blobDir);
    const messages = [
      { role: "user", content: "go" },
      call("c1", "read_file", { path: "a.png" }),
      tool("c1", [{ type: "text", text: "old image" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]),
      call("c2", "read_file", { path: "a.png" }),
      tool("c2", "new image"),
      tool("c3", "recent-a"),
      tool("c4", "recent-b"),
    ];
    const sized = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 1, writeBlobs: false });
    assert.deepEqual(fs.readdirSync(blobDir), before);
    assert.match(JSON.stringify(sized.messages[2].content), /blob:sizing/);
    const swept = sweepWorkingMemory(messages, { blobDir, keepRecentToolMessages: 1 });
    assert.equal(Array.isArray(swept.messages[2].content), true);
    assert.equal(swept.messages[2].content.some((part) => part.type === "image_url"), true);
    assert.match(swept.messages[2].content[0].text, /Superseded by later identical call/);
    const empty = sweepWorkingMemory(null, { blobDir, writeBlobs: false });
    assert.equal(empty.messages, null);
  });
});
