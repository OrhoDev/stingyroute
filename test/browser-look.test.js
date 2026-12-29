// A browser call counts as a check only when it reached a page.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkedMessage, noteCall } from "../src/checked.js";

const at = { session: "s", prompt: "p" };
const text = (value) => [{ type: "text", text: value }];
const message = (...calls) => checkedMessage(calls.reduce(
  (entries, [tool, response, failed = false]) => noteCall(entries, { ...at, tool, input: {}, response, failed, now: 2 }),
  noteCall([], { ...at, tool: "Edit", input: { file_path: "a.html" }, response: {}, now: 1 }),
), at);
const OFFLINE = "Browser extension is not connected. Please ensure the Claude browser extension is installed and running (https://claude.ai/chrome), and that you are logged into claude.ai with the same account as Claude Code. If this is your first time connecting to Chrome, you may need to restart Chrome for the installation to take effect.";
const PICTURE = [{ type: "image", source: { type: "base64", data: "x" } }];

describe("a look in the browser", () => {
  it("does not count when the browser could not be reached", () => {
    for (const tool of ["tabs_context_mcp", "navigate", "computer", "read_page"]) assert.match(message([`mcp__claude-in-chrome__${tool}`, text(OFFLINE)]), /NOT TESTED/, tool);
    assert.match(message(["mcp__claude-in-chrome__navigate", OFFLINE]), /NOT TESTED/);
    assert.match(message(["mcp__playwright__browser_navigate", text("### Error\nError: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/")]), /NOT TESTED/);
    assert.match(message(["mcp__playwright__browser_snapshot", "", true]), /NOT TESTED/);
  });
  it("does not count when only tabs or windows were handled", () => {
    for (const tool of ["mcp__claude-in-chrome__tabs_context_mcp", "mcp__claude-in-chrome__tabs_create_mcp", "mcp__claude-in-chrome__tabs_close_mcp", "mcp__claude-in-chrome__resize_window", "mcp__claude-in-chrome__list_connected_browsers", "mcp__playwright__browser_tabs", "mcp__playwright__browser_close", "mcp__playwright__browser_install"]) assert.match(message([tool, text("ok")]), /NOT TESTED/, tool);
  });
  it("counts when a page was opened, read or photographed, and stays when a later call fails", () => {
    const looked = /Tried out after the last change: a look in the browser/;
    assert.match(message(["mcp__claude-in-chrome__computer", PICTURE]), looked);
    assert.match(message(["mcp__claude-in-chrome__navigate", text("Navigated to http://localhost:3000")]), looked);
    assert.match(message(["mcp__claude-in-chrome__read_page", text("heading \"Test shop\" [ref_1]\n the server is not connected")]), looked);
    assert.match(message(["mcp__claude-in-chrome__computer", PICTURE], ["mcp__claude-in-chrome__tabs_context_mcp", text(OFFLINE)]), looked);
  });
});
