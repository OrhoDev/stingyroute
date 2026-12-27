// One-command setup for people on a subscription. Neither function here reads a login file or token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findBinary } from "./find-binary.js";
import { buildSpawn } from "./wrapper.js";

export const PLUGIN_SOURCE = "OrhoDev/stingyroute";
const PLUGIN_ID = "stingyroute@stingyroute";

// How to spell a command so that it works when pasted: npx leaves nothing called "stingyroute" on PATH.
export const SELF = /[\\/]_npx[\\/]/.test(fileURLToPath(import.meta.url)) ? "npx stingyroute" : "stingyroute";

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

// Installs the Claude Code plugin through Claude Code itself. Claude Code keeps its own login and its own connection.
export function setupClaude({ env = process.env, log = console.log } = {}) {
  const binary = findBinary("claude", env);
  if (!binary) throw new Error('"claude" was not found on PATH. Install Claude Code (https://code.claude.com/docs/en/setup), then run this again.');
  if (hasManualHooks(env)) {
    log("StingyRoute's hooks are already in your Claude Code settings.json, so there is nothing to install.");
    log("To switch to the plugin, which updates through Claude Code, remove those hooks and run this again.");
    return false;
  }
  for (const args of [["plugin", "marketplace", "add", PLUGIN_SOURCE], ["plugin", "install", PLUGIN_ID]]) {
    const result = runTool(binary, args, env, { stdio: ["ignore", "inherit", "inherit"], timeout: 180_000 });
    if (result.error || result.status !== 0) {
      throw new Error(`"claude ${args.join(" ")}" failed${result.error ? `: ${result.error.message}` : ""}. Update Claude Code with "claude update", then run this again.`);
    }
  }
  log("");
  log("Done. Restart Claude Code, then use it as usual with: claude");
  log("StingyRoute now trims bulky tool output and stops repeated tool calls. Claude Code still talks straight to");
  log(`Anthropic, and StingyRoute never sees your login. See what it saved with: ${SELF} stats`);
  log(`Provider routing, spend caps and the cache dashboard need the proxy, which works with API keys: ${SELF} claude`);
  log(`Undo: claude plugin uninstall ${PLUGIN_ID}`);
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
