// Deterministic boilerplate filtering for browser accessibility trees and HTML. The result depends only on the input
// text, so the same snapshot keeps the same bytes on every turn.

// A line of an accessibility tree: "- role "name" [ref=e1]:", with or without the dash.
const TREE_LINE = /^\s*(?:- )?[a-z]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])+:?.*$|^\s*- [a-z]+\b.*$/;
// Wrappers with no name, text or state. A [cursor=pointer] or any other attribute keeps the line, since it may be clicked.
const EMPTY_WRAPPER = /^\s*(?:- )?(?:generic|none|presentation|separator|img)(?: \[ref[=_]\w+\])?:?\s*$/;
// Repeats of these may each be a different target, so their lines are never collapsed.
const INTERACTIVE = /^\s*(?:- )?(?:button|link|textbox|searchbox|checkbox|radio|combobox|listbox|option|menuitem\w*|tab|switch|slider|spinbutton|treeitem|gridcell)\b|\[cursor=pointer\]/;
const REF = / ?\[ref[=_]\w+\]/g;
const MIN_REPEAT = 3;
const MIN_TREE_LINES = 20;

// Text in which every ref is a target for the next action, in Playwright's or Anthropic's way of writing it.
export const SNAPSHOT_TEXT = /\[ref(?:=[A-Za-z0-9]+|_\d+)\]|["']ref["']?\s*:\s*["'](?:ref_\d+|[a-z]*\d*e\d+)["']|Snapshot changes since r\d+|^\s*#{0,6}\s*Snapshot r\d+|^### Snapshot\b/m;

const indentOf = (line) => line.length - line.trimStart().length;

export function looksLikeTree(text) {
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length < MIN_TREE_LINES) return false;
  return lines.filter((line) => TREE_LINE.test(line)).length >= lines.length / 2;
}

function filterTree(text) {
  const dropped = [];
  const lines = text.split("\n").filter((line) => {
    if (!EMPTY_WRAPPER.test(line)) return true;
    dropped.push(...(line.match(REF) || []));
    return false;
  });
  const hasChildren = (at) => at + 1 < lines.length && indentOf(lines[at + 1]) > indentOf(lines[at]);
  const out = [];
  for (let i = 0; i < lines.length;) {
    const key = lines[i].replace(REF, "");
    let j = i + 1;
    if (lines[i].trim() && !INTERACTIVE.test(lines[i]) && !hasChildren(i)) {
      while (j < lines.length && lines[j].replace(REF, "") === key && !hasChildren(j)) j += 1;
    }
    if (j - i >= MIN_REPEAT) {
      // The refs of the omitted lines are listed, so each one can still be targeted.
      const refs = lines.slice(i + 1, j).flatMap((line) => line.match(REF) || []).join("");
      out.push(lines[i], `${" ".repeat(indentOf(lines[i]))}(${j - i - 1} identical lines omitted)${refs ? ` refs:${refs}` : ""}`);
    }
    else out.push(...lines.slice(i, j));
    i = j;
  }
  if (dropped.length) out.push(`(empty wrappers omitted) refs:${dropped.join("")}`);
  return out.join("\n");
}

function filterHtml(text) {
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(?:[ \t]*\r?\n){2,}/g, "\n");
}

// Returns the filtered text, or the input itself when it is neither a tree nor an HTML document.
export function filterDomText(text) {
  // A Playwright diff only reads correctly with all of its lines.
  if (/Snapshot changes since r\d+/.test(text)) return text;
  if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(text)) return filterHtml(text);
  return looksLikeTree(text) ? filterTree(text) : text;
}

const LONG_TEXT = 200;
// "- listitem [ref=e4]:" once its ref is gone: a level of the page that says nothing by itself.
const BARE = /^(?:- )?[a-z]+:?$/;

// A long page tree with everything that can be used and read at a glance: every line that may be clicked or filled in
// stays as it is, headings and names stay, levels without a name go, and long text is shortened. Null when the text is
// not a tree, or is a list of changes, which only reads correctly whole.
export function outlinePage(text) {
  if (/Snapshot changes since r\d+/.test(text) || !looksLikeTree(text)) return null;
  const open = [];
  const out = [];
  for (const line of text.split("\n")) {
    if (!TREE_LINE.test(line)) {
      out.push(line);
      continue;
    }
    const indent = indentOf(line);
    while (open.length && open.at(-1).indent >= indent) open.pop();
    let shown = line.trim();
    if (!INTERACTIVE.test(line) && !/\[(?:active|focused|selected|checked|expanded)/.test(line)) {
      shown = shown.replace(REF, "");
      if (shown.length > LONG_TEXT) shown = `${shown.slice(0, LONG_TEXT)}...`;
      if (BARE.test(shown)) {
        open.push({ indent, shown: false });
        continue;
      }
    }
    out.push(" ".repeat(open.filter((level) => level.shown).length) + shown);
    open.push({ indent, shown: true });
  }
  return out.join("\n");
}
