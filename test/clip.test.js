import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { slimClipText, clipboardWriteCommand } from "../src/clip.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");

describe("clip", () => {
  let home;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-clip-"));
    process.env.STINGYROUTE_HOME = home;
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  function runClip(args, input) {
    return spawnSync(process.execPath, [BIN, "clip", "--stdin", "--stdout", ...args], {
      input,
      encoding: "utf8",
      shell: false,
      env: { ...process.env, STINGYROUTE_HOME: home },
    });
  }

  it("honors --kind auto, dom, log, file, and json", () => {
    const html = `<html><script>${"x".repeat(80)}</script><p>Hi</p></html>`;
    assert.doesNotMatch(slimClipText(html, { kind: "dom" }).text, /<script/);
    assert.equal(slimClipText(html, { kind: "file" }).text, html);
    const logs = "INFO ready\nINFO ready\nINFO ready\n";
    assert.match(slimClipText(logs, { kind: "log" }).text, /\(\.\.\.repeated 3 times\)/);
    assert.equal(slimClipText('{\n  "a": 1\n}', { kind: "json" }).text, '{"a":1}');
    assert.equal(slimClipText("function a() {\n  return 1;\n}\n", { kind: "auto" }).contentKind, "file");
  });

  it("redacts secrets unless --no-redact is set", () => {
    const secret = "token sk-abcdefghijklmnopqrstuvwxyz";
    const redacted = runClip([], secret);
    assert.equal(redacted.status, 0);
    assert.match(redacted.stdout, /\[REDACTED_SECRET\]/);
    assert.match(redacted.stderr, /clip:/);
    const raw = runClip(["--no-redact"], secret);
    assert.match(raw.stdout, /sk-abcdefghijklmnopqrstuvwxyz/);
  });

  it("supports --dry-run and empty input", () => {
    const dry = runClip(["--dry-run"], "<html><script>x</script><p>Hi</p></html>");
    assert.equal(dry.status, 0);
    assert.doesNotMatch(dry.stdout, /<script/);
    const empty = runClip([], "");
    assert.equal(empty.status, 0);
    assert.equal(empty.stdout, "");
    assert.match(empty.stderr, /empty input/);
  });

  it("writes the Windows clipboard through stdin rather than command arguments", () => {
    if (process.platform !== "win32") return;
    const spec = clipboardWriteCommand();
    assert.equal(spec.inputViaStdin, true);
    assert.equal(spec.args.join(" ").includes("SECRET_PAYLOAD"), false);
    assert.match(spec.args.join(" "), /ReadToEnd\(\)/);
    assert.match(spec.args.join(" "), /Set-Clipboard/);
    assert.match(spec.args.join(" "), /UTF8/);
  });
});
