import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readBlobSlice } from "../src/mcp.js";
import { writeBlob } from "../src/blobs.js";
import { printHookConfig } from "../src/hook.js";

describe("rescan glue", () => {
  let home;
  let blobDir;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-glue-"));
    blobDir = path.join(home, "blobs");
    fs.mkdirSync(blobDir, { recursive: true });
  });

  after(() => {
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it("hardlinked read_blob targets are rejected and writeBlob does not keep a mismatched plant", () => {
    const secret = "HARDLINK-SECRET-SHOULD-NOT-LEAK";
    const outside = path.join(home, "secret.txt");
    fs.writeFileSync(outside, secret);
    const id = "aaaaaaaaaaaaaaaa";
    const planted = path.join(blobDir, `${id}.txt`);
    fs.linkSync(outside, planted);
    const config = { runtime: { blobSpilloverDir: blobDir } };
    assert.throws(() => readBlobSlice({ id }, config), /rejected|mismatch|hardlink/i);
    const written = writeBlob("real blob body", blobDir);
    const realId = crypto.createHash("sha256").update("real blob body").digest("hex").slice(0, 16);
    assert.equal(written, realId);
    const slice = readBlobSlice({ id: realId }, config);
    assert.match(slice, /real blob body/);
  });

  it("dashboard error note has error styling", () => {
    const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
    assert.match(html, /#note\.err\s*\{[^}]*color:\s*#e7b4b4/);
  });

  it("Windows print-config command fields use the PowerShell call operator", () => {
    if (process.platform !== "win32") return;
    const parsePrinted = (target) => JSON.parse(printHookConfig(target).split("\n").slice(2).join("\n"));
    assert.match(parsePrinted("claude").hooks.PreToolUse[0].hooks[0].command, /^& "/);
    assert.match(parsePrinted("codex").hooks.PreToolUse[0].hooks[0].command, /^& "/);
    assert.match(parsePrinted("antigravity")["stingyroute-loop"].PreToolUse[0].hooks[0].command, /^& "/);
    assert.match(parsePrinted("gemini-cli").hooks.BeforeTool[0].hooks[0].command, /^& "/);
    assert.match(parsePrinted("cursor").hooks.preToolUse[0].command, /^& "/);
  });
});
