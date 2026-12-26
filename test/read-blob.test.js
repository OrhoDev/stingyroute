import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleMcpMessage, readBlobSlice } from "../src/mcp.js";
import { parseJsonPath, sliceBlob } from "../src/blob-slice.js";
import { spillMarker, writeBlob } from "../src/blobs.js";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stingyroute.js");
const numbered = (count) => Array.from({ length: count }, (_, i) => `row ${i + 1}`).join("\n") + "\n";

describe("read_blob slicing", () => {
  it("returns numbered line ranges with total and next cursor", () => {
    assert.equal(sliceBlob("a\r\nb\r\nc\r\n", { start_line: 2, end_line: 3 }), "2: b\n3: c\n[lines 2..3 of 3 total; next: none]");
    assert.match(sliceBlob("a\nb", { mode: "lines", end_line: 99 }), /lines 1\.\.2 of 2 total; next: none/);
    assert.match(sliceBlob("", { mode: "lines" }), /0 lines total/);
  });

  it("caps line replies and pages through every line exactly once", () => {
    const text = numbered(3000);
    const seen = [];
    let start = 1;
    while (start) {
      const reply = sliceBlob(text, { mode: "lines", start_line: start });
      assert.ok(reply.length < 8500);
      seen.push(...reply.split("\n").slice(0, -1));
      const next = /next start_line=(\d+)/.exec(reply);
      if (next) assert.match(reply, /output cut/);
      start = next ? Number(next[1]) : 0;
    }
    assert.deepEqual(seen, Array.from({ length: 3000 }, (_, i) => `${i + 1}: row ${i + 1}`));
  });

  it("cuts an oversized single line and points to the chars cursor", () => {
    const text = `head\n${"x".repeat(20000)}TAIL\nlast`;
    const reply = sliceBlob(text, { start_line: 2 });
    assert.ok(reply.length < 8500);
    const offset = Number(/mode=chars offset=(\d+)/.exec(reply)[1]);
    assert.equal(offset, 5 + reply.split("\n")[0].length - "2: ".length);
    assert.match(reply, /next start_line=3/);
  });

  it("searches plain text case-insensitively and pages matches", () => {
    const text = "alpha\nBeta (x)\ngamma\nbeta (X)\nbeta (x)";
    const first = sliceBlob(text, { query: "beta (x)", max_matches: 2 });
    assert.match(first, /^2: Beta \(x\)\n4: beta \(X\)\n\[2 of 3 matching lines shown/);
    assert.match(first, /of 5 total; output cut at max_matches=2; next start_line=5\]/);
    assert.match(sliceBlob(text, { query: "beta", start_line: 5 }), /^5: beta \(x\)\n\[1 of 1/);
    assert.match(sliceBlob(text, { query: ".*" }), /0 of 0 matching lines/);
  });

  it("keeps a match visible in a long line and caps search replies", () => {
    const long = `${"a".repeat(5000)}NEEDLE${"b".repeat(5000)}`;
    assert.match(sliceBlob(long, { query: "needle" }), /NEEDLE/);
    const many = sliceBlob(Array(500).fill(`needle ${"z".repeat(300)}`).join("\n"), { query: "needle", max_matches: 200 });
    assert.ok(many.length < 8500);
    assert.match(many, /output cut at 8000 chars; next start_line=\d+/);
  });

  it("keeps character slicing, caps limit and never splits a surrogate pair", () => {
    assert.match(sliceBlob("abcdef", { offset: 1, limit: 2 }), /^bc\n\[showing 1\.\.3 of 6 chars; 1 lines total; next offset=3\]$/);
    assert.match(sliceBlob("y".repeat(30000), { limit: 20000 }), /showing 0\.\.8000 of 30000 chars.*output cut.*next offset=8000/);
    assert.match(sliceBlob("y".repeat(30000), {}), /showing 0\.\.4000 /);
    assert.match(sliceBlob("a\u{1F600}b", { limit: 2 }), /^a\n\[showing 0\.\.1 of 4/);
  });

  it("parses only dotted keys and array indexes", () => {
    assert.deepEqual(parseJsonPath("a.b[0][12].c-d.$ref"), ["a", "b", 0, 12, "c-d", "$ref"]);
    assert.deepEqual(parseJsonPath("[2].id"), [2, "id"]);
    for (const bad of ["", "$", "$.a", ".a", "a..b", "a.", "a[", "a[-1]", "a[01]", "a[*]", "a[0]b", "a b", "a['b']", "a[?(@.x)]", 5]) {
      assert.throws(() => parseJsonPath(bad), /invalid json_path/, String(bad));
    }
  });

  it("returns JSON values, pages large ones and hints on missing paths", () => {
    const text = JSON.stringify({ results: [{ name: "one" }, { name: "two" }], big: "q".repeat(20000) });
    assert.match(sliceBlob(text, { json_path: "results[1].name" }), /^"two"\n\[json_path results\[1\]\.name: string;/);
    const big = sliceBlob(text, { json_path: "big" });
    assert.ok(big.length < 4600);
    assert.match(big, /output cut; next offset=4000/);
    assert.match(sliceBlob(text, { json_path: "big", offset: 20000 }), /next: none/);
    assert.throws(() => sliceBlob(text, { json_path: "results[5]" }), /results is array of 2, valid indexes \[0\]\.\.\[1\]/);
    assert.throws(() => sliceBlob(text, { json_path: "nope" }), /the root is object with keys: results, big/);
    for (const path_ of ["constructor", "__proto__", "results.length"]) {
      assert.throws(() => sliceBlob(text, { json_path: path_ }), /not found/);
    }
    assert.throws(() => sliceBlob("not json", { json_path: "a" }), /not valid JSON/);
    assert.match(sliceBlob('{"id":12345678901234567890}', { json_path: "id" }), /may be rounded/);
  });

  it("rejects bad ranges with the valid range", () => {
    assert.throws(() => sliceBlob("a\nb", { start_line: 3 }), /valid lines are 1\.\.2/);
    assert.throws(() => sliceBlob("a\nb", { start_line: 2, end_line: 1 }), /before start_line/);
    assert.throws(() => sliceBlob("a\nb", { start_line: 0 }), /at least 1/);
    assert.throws(() => sliceBlob("abc", { offset: 3 }), /valid offsets are 0\.\.2/);
    assert.throws(() => sliceBlob("abc", { offset: -1 }), /at least 0/);
    assert.throws(() => sliceBlob("abc", { limit: 1.5 }), /integer/);
    assert.throws(() => sliceBlob("abc", { mode: "regex" }), /chars, lines, json_path, search/);
    assert.throws(() => sliceBlob("abc", { mode: "search" }), /query/);
  });

  it("builds a marker whose handle read_blob accepts", () => {
    const id = "0123456789abcdef";
    assert.equal(spillMarker(id), `[truncated; blob:${id}; read_blob id=blob:${id} mode=lines start_line=1 end_line=80]`);
  });
});

describe("read_blob over MCP", () => {
  let home;
  let config;
  let id;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-blob-"));
    const blobDir = path.join(home, "blobs");
    config = { runtime: { blobSpilloverDir: blobDir } };
    id = writeBlob(numbered(5), blobDir);
  });

  after(() => fs.rmSync(home, { recursive: true, force: true }));

  const call = (args) => handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_blob", arguments: args } }, config);

  it("accepts blob:<id> and the bare id", () => {
    assert.equal(readBlobSlice({ id: `blob:${id}` }, config), readBlobSlice({ id }, config));
    for (const bad of [`blob:blob:${id}`, `BLOB:${id}`, `${id}.txt`, `blob:../${id}`, [id], undefined]) {
      assert.throws(() => readBlobSlice({ id: bad }, config), /16 hex/);
    }
  });

  it("is listed as read-only", async () => {
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, config);
    const tool = listed.result.tools.find((item) => item.name === "read_blob");
    assert.deepEqual(tool.annotations, { readOnlyHint: true });
    assert.deepEqual(tool.inputSchema.properties.mode.enum, ["chars", "lines", "json_path", "search"]);
  });

  it("reports failures as isError results, not protocol errors", async () => {
    for (const args of [{ id: "blob:ffffffffffffffff" }, { id, start_line: 50 }, { id, json_path: "$.a" }, {}]) {
      const reply = await call(args);
      assert.equal(reply.error, undefined);
      assert.equal(reply.result.isError, true);
    }
    assert.match((await call({ id: "blob:ffffffffffffffff" })).result.content[0].text, /blob not found: unknown or expired/);
  });

  it("serves the stdio protocol with JSON-only stdout and exits when stdin closes", () => {
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      { jsonrpc: "2.0", id: 3, method: "server/discover" },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_blob", arguments: { id: `blob:${id}`, start_line: 2, end_line: 2 } } },
    ];
    const run = spawnSync(process.execPath, [BIN, "mcp"], {
      input: messages.map((message) => JSON.stringify(message)).join("\n") + "\n",
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, STINGYROUTE_HOME: home, BLOB_SPILLOVER_DIR: "" },
    });
    assert.equal(run.status, 0, run.stderr);
    const replies = run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3, 4]);
    assert.equal(replies[0].result.protocolVersion, "2025-11-25");
    assert.equal(replies[1].result.protocolVersion, "2025-03-26");
    assert.ok(replies[2].result.supportedVersions.includes("2026-07-28"));
    assert.equal(replies[3].result.content[0].text, "2: row 2\n[lines 2..2 of 5 total; next: none]");
  });
});
