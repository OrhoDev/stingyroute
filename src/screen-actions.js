// Which tool calls act on a screen, and whether an answer shows what happened. Used by the loop stop.
export const BROWSER_TOOL = /(?:^|__|\.)computer(?:_use)?$|computer[_-]use|browser|screenshot|playwright|puppeteer|chrome|devtools/i;
const ACTS = /(?:^|_)(?:\w*click|tap|scroll|key|press|type|drag|hover|swipe|move|mouse\w*|wait)(?:_|$)/i;
const CLICKS = /click|tap/i;
const NEAR = 10;
// An answer with a picture, or with this much text, shows the page. "Clicked" does not.
const SHOWS_CHARS = 200;
// How often an action may repeat when nobody can see what it does.
export const BLIND_REPEATS = 15;

// Null for anything but an action. A click gives its place apart, because an agent that is stuck often clicks around it.
export function screenAction(tool, input) {
  if (!BROWSER_TOOL.test(tool)) return null;
  const action = typeof input?.action === "string" ? input.action : tool.split(/__|\./).at(-1);
  if (!ACTS.test(action)) return null;
  const { coordinate, x, y, ...rest } = input || {};
  const at = Array.isArray(coordinate) ? coordinate : [x, y];
  return CLICKS.test(action) && at.length === 2 && at.every(Number.isFinite) ? { input: rest, at } : { input };
}

export const near = (a, b) => (!a && !b) || Boolean(a && b && Math.abs(a[0] - b[0]) <= NEAR && Math.abs(a[1] - b[1]) <= NEAR);

export function showsScreen(answer) {
  const parts = Array.isArray(answer) ? answer : Array.isArray(answer?.content) ? answer.content : null;
  if (parts?.some((part) => part?.type === "image" || part?.source || part?.image_url)) return true;
  return (parts ? parts.map((part) => part?.text ?? "").join("") : typeof answer === "string" ? answer : JSON.stringify(answer ?? "")).length >= SHOWS_CHARS;
}
