// What Claude Code gets back from browser tools: whole pages without clutter, and no second copy of the same screenshot.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../src/config.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "sr-screen-"));
process.env.STINGYROUTE_HOME = home;
const { handleHookEvent } = await import("../src/hook.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

const transcript = path.join(home, "t.jsonl");
fs.writeFileSync(transcript, "{}\n");
const event = (name, payload, settings = {}) => handleHookEvent({ target: "claude", event: name, payload: { session_id: "s", transcript_path: transcript, cwd: home, ...payload }, config: { settings: { ...DEFAULT_SETTINGS, ...settings } }, persistMetrics: false }).stdout;
const post = (tool, response, { session = "s", settings, input = {} } = {}) => event("post-tool", { session_id: session, tool_name: tool, tool_input: input, tool_response: response }, settings).hookSpecificOutput?.updatedToolOutput;
const text = (value) => [{ type: "text", text: value }];
const image = (data) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });

describe("pages from browser tools", () => {
  const page = Array.from({ length: 700 }, (_, i) => `  - generic [ref=e${i}a]:\n    - button "Item ${i}" [ref=e${i}]`).join("\n");
  it("keeps every button of a long page and drops the clutter", () => {
    const long = `### Page\n- Page URL: http://localhost/\n### Snapshot\n${page}`;
    const [{ text: out }] = post("mcp__playwright__browser_snapshot", text(long));
    assert.ok(out.length < long.length * 0.85, `${out.length} of ${long.length}`);
    for (let i = 0; i < 700; i += 1) assert.ok(out.includes(`- button "Item ${i}" [ref=e${i}]`), `${i}`);
    const id = /Full page: blob:([0-9a-f]{16})/.exec(out)[1];
    assert.equal(fs.readFileSync(path.join(home, "blobs", `${id}.txt`), "utf8"), long);
  });
  it("only shortens what cannot be clicked, and keeps a short page as it is", () => {
    const story = "word ".repeat(100).trim();
    const rows = Array.from({ length: 300 }, (_, i) => `  - listitem [ref=e${i}a]:\n    - paragraph [ref=e${i}b]: ${story}\n    - generic [ref=e${i}c] [cursor=pointer]: ${story}\n    - link "${story}" [ref=e${i}d]:\n      - /url: /item/${i}\n  - heading "Part ${i}" [level=2] [ref=e${i}e]`).join("\n");
    const [{ text: out }] = post("mcp__playwright__browser_snapshot", text(`- main [ref=e1]:\n${rows}`));
    for (const i of [0, 150, 299]) {
      assert.ok(out.includes(`- generic [ref=e${i}c] [cursor=pointer]: ${story}\n`));
      assert.ok(out.includes(`- link "${story}" [ref=e${i}d]:\n`));
      assert.ok(out.includes(`- /url: /item/${i}\n`));
      assert.ok(out.includes(`- heading "Part ${i}" [level=2]\n`));
    }
    assert.match(out, /- paragraph: word [^\n]{150,200}\.\.\.\n/);
    const small = `- main [ref=e1]:\n${rows.split("\n").slice(0, 24).join("\n")}`;
    assert.equal(post("mcp__playwright__browser_snapshot", text(small)), undefined);
  });
  it("keeps Anthropic's page tree and Playwright's list of changes whole", () => {
    const tree = Array.from({ length: 900 }, (_, i) => `link "Section ${i}" [ref_${i}]`).join("\n");
    assert.equal(post("mcp__claude-in-chrome__read_page", text(tree)), undefined);
    assert.equal(post("mcp__playwright__browser_click", text(`Snapshot changes since r1\n${page}`)), undefined);
  });
  it("takes scripts out of HTML first, and keeps the full page to look up", () => {
    const html = `<!DOCTYPE html><html><script>${"x();".repeat(5000)}</script><body><button id="pay">Pay</button></body></html>`;
    const [{ text: out }] = post("mcp__chrome-devtools__evaluate", text(html));
    assert.match(out, /<button id="pay">Pay<\/button>/);
    assert.match(out, /blob:[0-9a-f]{16}/);
    assert.ok(out.length < 500);
  });
  it("still shortens an article, and leaves secret keys out of a page", () => {
    assert.match(post("mcp__claude-in-chrome__get_page_text", text("Some words of an article. ".repeat(2000)))[0].text, /truncated/);
    const key = ["sk", "ant", "api03", "q7Rk2mZp9Xv4Tn8Bw3Ls6Hd1q7Rk2mZp9Xv4"].join("-");
    assert.ok(!post("mcp__playwright__browser_snapshot", text(`${page}\n  - textbox "Key" [ref=e9999]: ${key}`))[0].text.includes(key));
  });
  it("does not treat a command that prints a page tree as a page", () => {
    assert.match(post("Bash", { stdout: page, stderr: "" }).stdout, /truncated|blob:/);
  });
});

describe("the same screenshot again", () => {
  const shoot = (data, options) => post("mcp__claude-in-chrome__computer", [{ type: "text", text: "Took a screenshot" }, image(data)], { input: { action: "screenshot" }, ...options });
  it("is replaced by a note once, and then shown again", () => {
    assert.equal(shoot("one"), undefined);
    const again = shoot("one");
    assert.deepEqual(again.map((part) => part.type), ["text", "text"]);
    assert.equal(again[0].text, "Took a screenshot");
    assert.match(again[1].text, /exactly the same/);
    assert.equal(shoot("one"), undefined);
  });
  it("is shown when the screen changed in between, in another session, after a compaction, or when turned off", () => {
    shoot("a");
    shoot("b");
    assert.equal(shoot("a"), undefined);
    assert.equal(shoot("a", { session: "other" }), undefined);
    shoot("c");
    event("pre-compact", {});
    assert.equal(shoot("c"), undefined);
    shoot("d");
    fs.appendFileSync(transcript, '{"subtype":"compact_boundary"}\n');
    assert.equal(shoot("d"), undefined);
    assert.equal(shoot("d", { settings: { rereadReferences: false } }), undefined);
  });
  it("does not hide a stuck agent from the loop stop", () => {
    const stopped = Array.from({ length: 12 }, (_, i) => {
      const about = i % 2 ? { tool_name: "mcp__claude-in-chrome__computer", tool_input: { action: "screenshot" }, tool_response: [image("stuck")] } : { tool_name: "mcp__claude-in-chrome__computer", tool_input: { action: "left_click", coordinate: [1, 1] }, tool_response: text("Clicked") };
      if (event("pre-tool", { session_id: "loop", ...about }).hookSpecificOutput?.permissionDecision === "deny") return true;
      event("post-tool", { session_id: "loop", ...about });
      return false;
    }).indexOf(true);
    assert.equal(stopped, 4);
  });
});
