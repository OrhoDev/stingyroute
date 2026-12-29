// One-command setup for people on a subscription. Neither function here reads a login file or token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureHome, stingyHome } from "./config.js";
import { findBinary, missingInWsl } from "./find-binary.js";
import { buildSpawn } from "./wrapper.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_FILES = [".claude-plugin", "hooks", "skills", "src", "package.json", "providers.json.example", "LICENSE"];
const PLUGIN_ID = "stingyroute@stingyroute";

// How to spell a command so that it works when pasted: npx leaves nothing called "stingyroute" on PATH.
// The installer for computers without Node.js names its own launcher.
export const SELF = process.env.STINGYROUTE_SELF || (/[\\/]_npx[\\/]/.test(fileURLToPath(import.meta.url)) ? "npx stingyroute" : "stingyroute");

function runTool(file, args, env, options = {}) {
  const target = buildSpawn(file, args, env);
  return spawnSync(target.command, target.args, { ...target.options, env, windowsHide: true, encoding: "utf8", ...options });
}

// True when settings.json already runs StingyRoute's hooks. With the plugin as well, every hook would run twice.
export function hasManualHooks(env = process.env) {
  const file = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "settings.json");
  try {
    const { hooks } = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return /stingyroute[^\n]*hook[^\n]*--target[^\n]*claude/i.test(JSON.stringify(hooks || {}));
  } catch {
    return false;
  }
}

// What the plugin should start Node.js with. The desktop app may not see the PATH of a terminal, so a full path is safer,
// but not one that disappears when a version manager or Homebrew updates Node.js.
export function nodeCommand(env = process.env, execPath = process.execPath) {
  const real = (file) => { try { return fs.realpathSync(file); } catch { return ""; } };
  if (real(execPath).startsWith(real(stingyHome()) + path.sep)) return execPath;
  const found = findBinary("node", env);
  if (!found || !path.isAbsolute(found) || real(found) !== real(execPath)) return "node";
  return /multishell|node@|[\\/]v?\d+\.\d+/i.test(found) ? "node" : found;
}

function useNode(target, command) {
  const edit = (file, change) => {
    const data = JSON.parse(fs.readFileSync(path.join(target, ...file), "utf8"));
    change(data);
    fs.writeFileSync(path.join(target, ...file), JSON.stringify(data, null, 2) + "\n");
  };
  edit(["hooks", "hooks.json"], ({ hooks }) => { for (const hook of Object.values(hooks).flat().flatMap((entry) => entry.hooks)) hook.command = command; });
  edit([".claude-plugin", "plugin.json"], ({ mcpServers }) => { for (const server of Object.values(mcpServers)) server.command = command; });
}

// False when the plugin points at a Node.js that is gone.
function pluginNodeExists() {
  try {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(stingyHome(), "claude-plugin", "hooks", "hooks.json"), "utf8"));
    const { command } = hooks.PreToolUse[0].hooks[0];
    return !path.isAbsolute(command) || fs.existsSync(command);
  } catch {
    return true;
  }
}

// Claude Code loads the plugin from this folder. A copy, because npx clears its own folder and a GitHub install needs Git.
function copyPlugin(env) {
  ensureHome();
  const target = path.join(stingyHome(), "claude-plugin");
  for (const name of PLUGIN_FILES) fs.cpSync(path.join(ROOT, name), path.join(target, name), { recursive: true, force: true });
  useNode(target, nodeCommand(env));
  return target;
}

// The `claude` command, or Anthropic's own npm package when only the desktop app is installed. Both write the user
// settings that the terminal and the desktop app's Code tab share.
function claudeCommand(env) {
  const binary = findBinary("claude", env);
  if (binary) return { file: binary, prefix: [] };
  const npx = findBinary("npx", env);
  return npx ? { file: npx, prefix: ["-y", "@anthropic-ai/claude-code"] } : null;
}

// "current", "old" or "none", from Claude Code's own list. "none" when it cannot say, because installing again is harmless.
export function pluginState(env = process.env) {
  try {
    const { stdout } = runTool(findBinary("claude", env), ["plugin", "list", "--json"], env, { cwd: os.homedir(), stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    const plugin = JSON.parse(stdout).find((item) => item.id === PLUGIN_ID && item.enabled !== false);
    if (!plugin) return "none";
    return plugin.version === JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version && pluginNodeExists() ? "current" : "old";
  } catch {
    return "none";
  }
}

// Installs the Claude Code plugin through Claude Code itself, or updates it. Claude Code keeps its own login and connection.
export function setupClaude({ env = process.env, log = console.log, platform = process.platform } = {}) {
  if (hasManualHooks(env)) {
    log("StingyRoute's hooks are already in your Claude Code settings.json, so there is nothing to install.");
    log("To switch to the plugin, remove those hooks and run this again.");
    return false;
  }
  const missing = missingInWsl("claude", env, platform);
  if (missing) throw new Error(missing);
  const claude = claudeCommand(env);
  if (!claude) throw new Error('Neither "claude" nor "npx" was found on PATH. Install Claude Code (https://code.claude.com/docs/en/setup), then run this again.');
  if (claude.prefix.length) log('The "claude" command is not on PATH, so this uses Anthropic\'s npm package to set up the desktop app. The first download can take a minute.');
  // Started through npx itself, this inherits its --package or --call, and the inner npx would then run the wrong thing.
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^npm_config_(package|call)$/i.test(name)));
  const steps = [["plugin", "marketplace", "add", copyPlugin(env)], ["plugin", "install", PLUGIN_ID]];
  for (const args of steps) {
    // From the home folder, so that npx cannot pick up a package or .npmrc from the project in the current one.
    const result = runTool(claude.file, [...claude.prefix, ...args], childEnv, { cwd: os.homedir(), stdio: ["ignore", "inherit", "inherit"], timeout: 300_000 });
    if (result.error || result.status !== 0) {
      const next = claude.prefix.length ? "Install Claude Code for the terminal (https://code.claude.com/docs/en/setup)" : 'Update Claude Code with "claude update"';
      throw new Error(`"claude ${args.join(" ")}" failed${result.error ? `: ${result.error.message}` : ""}. ${next}, then run this again.`);
    }
  }
  log("");
  log("Done. Restart Claude Code, or quit and reopen the Claude desktop app, then use it as usual.");
  log("This covers the terminal and local sessions in the desktop app's Code tab, not Chat, Cowork, cloud or WSL sessions.");
  log("StingyRoute now shortens long command output and stops repeated tool calls. Claude Code still talks straight to");
  log(`Anthropic, and StingyRoute never sees your login. See what it saved with: ${SELF} stats`);
  log(`Provider routing, spend caps and the cache dashboard need the proxy, which works with API keys: ${SELF} claude`);
  log('Check it: ask Claude to "run echo same three times in a row". StingyRoute should block the third one.');
  log("Update: run this again.");
  log(`Undo: ${claude.prefix.length ? "npx -y @anthropic-ai/claude-code" : "claude"} plugin uninstall ${PLUGIN_ID}`);
  return true;
}

// Asks Codex how it is signed in. Codex's auth file is never opened.
export function codexUsesChatgpt(binary, env = process.env) {
  try {
    const { stdout, stderr } = runTool(binary, ["login", "status"], env, { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    return /^Logged in using ChatGPT\b/im.test(`${stdout || ""}\n${stderr || ""}`);
  } catch {
    return false;
  }
}

const codexHome = (env) => env.CODEX_HOME || path.join(os.homedir(), ".codex");
const VERSION = () => JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const CODEX_FILES = ["src", "package.json", "providers.json.example", "LICENSE"];
const CODEX_EVENTS = { SessionStart: "session-start", UserPromptSubmit: "prompt", PreToolUse: "pre-tool", PermissionRequest: "asking", Stop: "stop", SessionEnd: "session-end" };

// True when StingyRoute's hooks were added to Codex by hand. With the plugin as well, every hook would run twice.
export function hasManualCodexHooks(env = process.env) {
  return ["hooks.json", "config.toml"].some((name) => {
    try {
      return /stingyroute[^\n]*hook[^\n]*--target[^\n]*codex/i.test(fs.readFileSync(path.join(codexHome(env), name), "utf8"));
    } catch {
      return false;
    }
  });
}

// Codex runs hooks in PowerShell, cmd or sh, and this has to read the same in all of them. PowerShell takes a quoted path
// at the start for plain text, so a path with spaces goes through cmd.
export function codexNode(file, platform = process.platform) {
  if (/^[\w:\\/.-]+$/.test(file)) return file;
  if (/["$`%&^!\n]/.test(file)) return "node";
  return platform === "win32" ? `cmd /d /c call "${file}"` : `"${file}"`;
}

// A folder that Codex can install from, with the plugin inside.
export function writeCodexPlugin(env = process.env) {
  const found = nodeCommand(env);
  const node = codexNode(found);
  if (node === "node" && !findBinary("node", env)) throw new Error("Codex could not find Node.js. Install it from https://nodejs.org, then run this again.");
  ensureHome();
  const market = path.join(stingyHome(), "codex-plugin");
  const plugin = path.join(market, "plugin");
  fs.rmSync(plugin, { recursive: true, force: true });
  for (const name of CODEX_FILES) fs.cpSync(path.join(ROOT, name), path.join(plugin, name), { recursive: true });
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  };
  const { name, version, author, homepage, license } = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  write(path.join(market, ".agents", "plugins", "marketplace.json"), { name: "stingyroute", plugins: [{ name, source: { source: "local", path: "./plugin" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }] });
  write(path.join(plugin, ".codex-plugin", "plugin.json"), { name, version, description: "Asks before Codex changes files, in plain words, and stops repeated tool calls.", author, homepage, license, hooks: "./hooks/hooks.json", mcpServers: "./.mcp.json" });
  // Codex does not pass its whole environment on to MCP servers.
  write(path.join(plugin, ".mcp.json"), { mcpServers: { stingyroute: { command: found, args: ["./src/codex-mcp.js"], cwd: ".", ...(env.STINGYROUTE_HOME ? { env: { STINGYROUTE_HOME: stingyHome() } } : {}) } } });
  write(path.join(plugin, "hooks", "hooks.json"), { hooks: Object.fromEntries(Object.entries(CODEX_EVENTS).map(([event, arg]) => [event, [{ hooks: [{ type: "command", command: `${node} "\${PLUGIN_ROOT}/src/codex-entry.js" ${arg}`, timeout: event === "SessionEnd" ? 3 : 30 }] }]])) });
  return market;
}

// "current", "old" or "none", from Codex's own list.
export function codexPluginState(binary, env = process.env) {
  try {
    const { stdout } = runTool(binary, ["plugin", "list", "--json"], env, { cwd: os.homedir(), stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
    const data = JSON.parse(stdout);
    const plugin = (Array.isArray(data) ? data : data.installed || data.plugins || []).find((item) => (item.pluginId || item.id) === PLUGIN_ID && item.installed !== false && item.enabled !== false);
    return !plugin ? "none" : plugin.version === VERSION() ? "current" : "old";
  } catch {
    return "none";
  }
}

// Installs the plugin through Codex itself, or updates it. Codex keeps its own login and connection.
export function setupCodex(binary, env = process.env) {
  for (const args of [["plugin", "marketplace", "add", writeCodexPlugin(env)], ["plugin", "add", PLUGIN_ID]]) {
    const result = runTool(binary, args, env, { cwd: os.homedir(), stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    if (result.error || result.status !== 0) throw new Error(`"codex ${args.join(" ")}" failed: ${(result.error?.message || result.stderr || result.stdout || "").trim().split("\n").at(-1)}. Update Codex with "codex update", then run this again.`);
  }
}
