import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditMemoryText, runCleanMemory } from "../src/clean-memory.js";

const SAMPLE = `# Project notes

- Use the local proxy for every coding request.
- Use the local proxy for every coding request.
- Use the local proxy for every coding request now.
- 2024-01-15 shipped the first dashboard.
- pasted log start
${"  pasted log line\n".repeat(42).trimEnd()}

## Rules
- Never leak API keys.

<!-- immutable -->
- Keep the safety preamble unchanged.
<!-- /immutable -->

## Scratch
- Temporary reminder.
`;

describe("clean-memory", () => {
  let dir;
  let file;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-clean-"));
    file = path.join(dir, "MEMORY.md");
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("detects exact duplicates, near-duplicates, stale dates, and oversized blocks", () => {
    const audit = auditMemoryText(SAMPLE, { staleDays: 30, now: new Date("2026-12-23T00:00:00Z") });
    const reasons = audit.findings.map((item) => item.reason);
    assert.equal(reasons.includes("exact-duplicate"), true);
    assert.equal(reasons.includes("near-duplicate"), true);
    assert.equal(reasons.includes("stale-date"), true);
    assert.equal(reasons.includes("oversized-block"), true);
    assert.match(audit.findings[0].detail, /re-sent every turn -> ~\d+ tokens per 100-turn session/);
  });

  it("marks immutable fences and Rules sections as protected", () => {
    const audit = auditMemoryText(SAMPLE, { staleDays: 30, now: new Date("2026-12-23T00:00:00Z") });
    const protectedEntries = audit.parsed.entries.filter((entry) => entry.protected).map((entry) => entry.text);
    assert.equal(protectedEntries.some((text) => text.includes("Never leak API keys.")), true);
    assert.equal(protectedEntries.some((text) => text.includes("Keep the safety preamble unchanged.")), true);
    assert.equal(audit.mutableText.includes("Never leak API keys."), false);
  });

  it("leaves the file untouched on dry-run and writes a backup before --apply", async () => {
    fs.writeFileSync(file, SAMPLE);
    const before = fs.readFileSync(file, "utf8");
    const dry = await runCleanMemory({ file, apply: false, merge: false });
    assert.equal(dry.wrote, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);

    const applied = await runCleanMemory({
      file,
      apply: true,
      merge: true,
      yes: true,
      mergeFn: async (chunk) => chunk.replace("Temporary reminder.", "Temporary reminder, tightened."),
    });
    assert.equal(applied.wrote, true);
    assert.equal(fs.existsSync(applied.backup), true);
    assert.equal(fs.readFileSync(applied.backup, "utf8"), before);
    const next = fs.readFileSync(file, "utf8");
    assert.match(next, /Temporary reminder, tightened/);
    assert.match(next, /Never leak API keys/);
    assert.match(next, /Keep the safety preamble unchanged/);
  });

  it("keeps a Rules section protected across a fenced code comment", () => {
    const text = "## Rules\n- never delete prod\n```bash\n# step one\nrm x\n```\n- always ask first\n";
    const audit = auditMemoryText(text);
    const ask = audit.parsed.entries.find((entry) => entry.text.includes("always ask first"));
    assert.equal(ask.protected, true);
    assert.equal(audit.mutableText.includes("always ask first"), false);
  });

  it("places a merge rewrite after a blank line between protected blocks", async () => {
    const mem = path.join(dir, "blank.md");
    fs.writeFileSync(mem, "<!-- immutable -->\nA\n<!-- /immutable -->\n\n<!-- immutable -->\nB\n<!-- /immutable -->\n- item one\n- item two\n");
    const result = await runCleanMemory({ file: mem, merge: true, mergeFn: async () => "- MERGED" });
    assert.match(result.nextText, /<!-- \/immutable -->\n\n<!-- immutable -->\nB\n<!-- \/immutable -->\n- MERGED/);
    assert.equal(result.nextText.includes("- item one"), false);
  });

  it("leaves sections with secrets unchanged and rejects rewrites that add the redaction marker", async () => {
    const key = ["sk", "proj", "AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH1234"].join("-");
    const mem = path.join(dir, "secret.md");
    fs.writeFileSync(mem, `# Notes\n\n- deploy token ${key}\n- keep me\n\n## Other\n\n- alpha\n- alpha again\n`);
    const seen = [];
    const result = await runCleanMemory({
      file: mem,
      merge: true,
      apply: true,
      yes: true,
      mergeFn: async (chunk) => {
        seen.push(chunk);
        return chunk.includes("alpha") ? "- alpha" : "- deploy token [REDACTED_SECRET]";
      },
    });
    const after = fs.readFileSync(mem, "utf8");
    assert.equal(seen.some((chunk) => chunk.includes(key)), false);
    assert.equal(after.includes(key), true);
    assert.equal(after.includes("[REDACTED_SECRET]"), false);
    assert.match(after, /- alpha\n/);
    assert.equal(result.skippedSecrets, 1);
    assert.match(result.report, /contain secrets: 1/);

    const echo = path.join(dir, "echo.md");
    fs.writeFileSync(echo, "# Notes\n\n- plain line\n- plain line two\n");
    await runCleanMemory({ file: echo, merge: true, apply: true, yes: true, mergeFn: async () => "- [REDACTED_SECRET]" });
    assert.equal(fs.readFileSync(echo, "utf8").includes("- plain line two"), true);
  });

  it("shows the report and diff before asking for approval", async () => {
    fs.writeFileSync(file, SAMPLE);
    const before = fs.readFileSync(file, "utf8");
    const order = [];
    const result = await runCleanMemory({
      file,
      apply: true,
      merge: true,
      mergeFn: async (chunk) => chunk.replace("Temporary reminder.", "Temporary reminder, tightened."),
      print: (text) => order.push(`print:${text}`),
      ask: async () => {
        order.push("ask");
        return "n";
      },
    });
    assert.equal(order.at(-1), "ask");
    assert.equal(order.some((entry) => entry.includes("clean-memory audit")), true);
    assert.equal(order.some((entry) => entry.includes("Temporary reminder, tightened.")), true);
    assert.equal(result.shown, true);
    assert.equal(result.wrote, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });

  it("does not write when dry-run overrides apply", async () => {
    fs.writeFileSync(file, SAMPLE);
    const before = fs.readFileSync(file, "utf8");
    const result = await runCleanMemory({
      file,
      apply: true,
      dryRun: true,
      merge: true,
      yes: true,
      mergeFn: async (chunk) => chunk.replace("Temporary reminder.", "Temporary reminder, tightened."),
    });
    assert.equal(result.wrote, false);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });
});
