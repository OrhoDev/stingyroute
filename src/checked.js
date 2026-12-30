// What was run after the last change of a request, so that the user sees whether a change was tried out. It uses what
// ran, not what the agent says about it.
import path from "node:path";
import { commandParts } from "./explain-first.js";

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const KEEP = 100;
const KEEP_MS = 24 * 60 * 60 * 1000;
// Notes and pictures have nothing to try out.
const NO_CODE = /\.(?:md|mdx|txt|rst|png|jpe?g|gif|webp|svg|ico|pdf|csv|log)$|(?:^|[\\/])(?:LICENSE|\.gitignore|\.env[\w.-]*)$/i;

// Each is matched at the start of one command, after what only starts another program.
const STARTERS = /^[\s({]*(?:(?:\w+=\S*|npx|bunx|pnpx|(?:npm|pnpm|yarn)\s+(?:exec|dlx)(?:\s+--)?|(?:poetry|uv|pipenv|hatch)\s+run|bundle\s+exec|(?:ba|z)?sh\s+-l?c|cross-env|time|sudo|env|timeout\s+\S+|--yes|-y)\s+)*(?:\.{0,2}\/?(?:[\w.-]+\/)*(?=[\w.-]+(?:\s|$)))?/;
const CHECKS = [
  ["tests", /^(?:(?:npm|pnpm|yarn|bun|deno)\s+(?:run\s+)?(?:test|t|e2e)(?![\w-])|(?:jest|vitest|mocha|pytest|phpunit|rspec|ctest|tox|playwright\s+test|cypress\s+run)(?=\s|$)|node\b.*\s--test\b|(?:go|cargo|dotnet|mvn|gradlew?|swift|mix|flutter|rails|make|php\s+artisan)\s+test\b|python3?\s+(?:-m\s+(?:unittest|pytest)|\S*manage\.py\s+test)\b)/],
  ["build", /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?![\w-])|(?:next|vite|webpack|astro|nuxt|go|cargo|dotnet|swift|flutter)\s+build\b|cargo\s+check\b|mvn\s+(?:package|compile)\b)/],
  ["code check", /^(?:(?:tsc|eslint|mypy|pyright|biome|phpstan|golangci-lint)(?=\s|$)|ruff\s+check|cargo\s+clippy|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|type-check|check)(?![\w-])|node\s+(?:--check|-c)\s)/],
  // Code typed into the command itself is often only a way to edit files.
  ["a run of the code", /^(?:(?:node|bun|python3?|ruby|php|java|deno\s+run|go\s+run|cargo\s+run|dotnet\s+run)\s+(?!-(?:[vVhecp]|-version|-help|-eval|-print)?(?:\s|$))[^\s<]|curl\b.*(?:localhost|127\.0\.0\.1))/],
];
const BROWSER = /^mcp__.*(?:chrome|playwright|puppeteer|browser|preview)/i;
// These handle tabs and windows, and show nothing of a page.
const NO_PAGE = /(?:^|_)(?:tabs?|close|install|resize|resize_window|(?:list_connected|select|switch)_browsers?)(?:_|$)/i;
// The start of an answer from a browser that was not reached, or that could not open the page.
const NO_BROWSER = /^\W*(?:Error\s+)?(?:Error: |(?:Browser|Chrome)(?: extension)? (?:is )?not (?:connected|installed|running)|(?:No|Multiple) (?:Chrome|browser)|.{0,80}ERR_CONNECTION_)/i;
const answerText = (answer) => (typeof answer === "string" ? answer : [answer?.content ?? answer].flat().map((part) => part?.text ?? "").join("\n"));
const reachedPage = (tool, response, failed) => !failed && !NO_PAGE.test(tool.split("__").at(-1)) && !NO_BROWSER.test(answerText(response));
// "npm test | tail" succeeds even when the tests fail, so the output counts as well.
const FAILED = /\b[1-9]\d*\s+(?:tests?\s+)?(?:failed|failing|failures?|errors?)\b|^(?:#|ℹ)\s*fail\s+[1-9]|\bfail(?:ed|ures?)?[:=]\s*[1-9]|^FAIL(?:ED)?\b|^\s*✖|^not ok\b|\berror TS\d+|\bnpm ERR!|^Traceback \(most recent|^\w*Error: /im;

// A test command that found no tests shows nothing. One run may have several parts, so any test that passed counts.
const NO_TESTS = /^(?:#|ℹ)\s*tests 0\s*$|\bno tests? (?:files? )?(?:found|ran|to run)\b|\bcollected 0 items\b|\brunning 0 tests\b|^\s*0 passing\b/im;
const SOME_PASSED = /\b[1-9]\d*\s+(?:tests?\s+)?pass(?:ed|ing)\b|^(?:#|ℹ)\s*pass\s+[1-9]/im;
const ranNothing = (kind, output) => kind === "tests" && NO_TESTS.test(output) && !SOME_PASSED.test(output) && !FAILED.test(output);

export function checkOf(tool, input) {
  if (BROWSER.test(tool)) return { kind: "a look in the browser", what: "" };
  if (!SHELL_TOOLS.has(tool)) return null;
  const command = String(input?.command || "");
  for (const part of commandParts(command)) {
    const found = CHECKS.find(([, pattern]) => pattern.test(part.replace(STARTERS, "")));
    if (found) return { kind: found[0], what: command };
  }
  return null;
}
const outputOf = (response) => (typeof response === "string" ? response : [response?.stdout, response?.stderr].filter((text) => typeof text === "string").join("\n"));

// Notes one call that ran. `writes` says whether a shell command changes files. Returns the new entries.
export function noteCall(entries, { session, prompt, tool, input, response, failed = false, writes = false, now }) {
  const key = { session, prompt };
  const old = entries.find((entry) => entry.session === session && entry.prompt === prompt) || { ...key, files: [], unnamed: false, check: null };
  let next = old;
  if (!failed || SHELL_TOOLS.has(tool)) {
    const target = FILE_TOOLS.has(tool) ? input?.file_path || input?.notebook_path : null;
    const diff = SHELL_TOOLS.has(tool) && !response?.bashEditDiff?.shared ? response?.bashEditDiff : null;
    const changed = [target, ...["changedFiles", "createdFiles", "deletedFiles"].flatMap((name) => (Array.isArray(diff?.[name]) ? diff[name] : []))]
      .filter((name) => typeof name === "string" && !NO_CODE.test(name));
    const unnamed = !changed.length && writes && !diff;
    if (changed.length || unnamed) next = { ...next, files: [...new Set([...next.files, ...changed])].slice(0, 500), unnamed: next.unnamed || unnamed, check: null };
  }
  const check = BROWSER.test(tool) && !reachedPage(tool, response, failed) ? null : checkOf(tool, input);
  if (check && !ranNothing(check.kind, outputOf(response))) next = { ...next, check: { kind: check.kind, what: check.what.replace(/\s+/g, " ").trim().slice(0, 60), ok: !failed && !FAILED.test(outputOf(response)), at: now } };
  if (next === old) return entries;
  return [...entries.filter((entry) => entry !== old && now - entry.at <= KEEP_MS), { ...next, at: now }].slice(-KEEP);
}

// Adds what the safety copy shows, for changes that no call named. A file changed after the last check was not checked.
export function withChanged(entries, { session, prompt }, changed, base = "") {
  const code = changed.filter(({ name }) => !NO_CODE.test(name));
  if (!code.length) return entries;
  const entry = entries.find((item) => item.session === session && item.prompt === prompt) || { session, prompt, files: [], unnamed: false, check: null };
  const key = (file) => (process.platform === "win32" ? path.resolve(base, file).toLowerCase() : path.resolve(base, file));
  const known = new Set(entry.files.map(key));
  const added = code.filter(({ name }) => !known.has(key(name)));
  // A script that made the change is no proof that the change works.
  const itself = !known.size && entry.check?.kind === "a run of the code";
  const check = entry.check && added.length && (itself || added.some(({ at }) => at > entry.check.at)) ? null : entry.check;
  return [...entries.filter((item) => item !== entry), { ...entry, files: [...entry.files, ...added.map(({ name }) => name)], check }];
}

const one = (text) => String(text).replace(/[\p{Cc}\p{Cf}]+/gu, " ");
// What the user is told when a request ends, or "".
export function checkedMessage(entries, { session, prompt }) {
  const entry = entries.find((item) => item.session === session && item.prompt === prompt);
  if (!entry || (!entry.files.length && !entry.unnamed)) return "";
  const count = entry.files.length;
  const changed = count ? `${count} file${count === 1 ? "" : "s"} changed` : "Files changed";
  const { check } = entry;
  if (!check) return `StingyRoute: ${changed}. NOT TESTED: nothing was run after the last change. You can ask: "Show me that it works."`;
  const name = `${check.kind}${check.what ? ` (${one(check.what)})` : ""}`;
  return check.ok ? `StingyRoute: ${changed}. Tried out after the last change: ${name}.` : `StingyRoute: ${changed}, but the last check FAILED: ${name}.`;
}
