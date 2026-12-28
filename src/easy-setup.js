// `stingyroute setup`: finds what is on this computer, shows the plan, asks, then does it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexSubEnabled } from "./passthrough-codex.js";
import { detectProviderKeys, enableSubscriptionPassthrough, explainFirstChosen, loadConfig, resolveApiKey, setExplainFirst } from "./config.js";
import { findBinary, missingInWsl } from "./find-binary.js";
import { SELF, codexUsesChatgpt, hasManualHooks, pluginState, setupClaude } from "./setup-cli.js";

const INSTALL_CLAUDE = "https://code.claude.com/docs/en/setup";

async function claudePlan({ env, log, ask }) {
  const missing = missingInWsl("claude", env);
  if (missing) return { note: missing };
  if (hasManualHooks(env)) return { found: "Claude Code: StingyRoute's hooks are already in its settings", ready: true };
  if (findBinary("claude", env)) {
    const state = pluginState(env);
    if (state === "current") return { found: "Claude Code: already set up", ready: true };
    return { found: "Claude Code", action: state === "old" ? "Claude Code: update the StingyRoute plugin" : "Claude Code: add the StingyRoute plugin. It stops repeated tool calls and shortens long output. Your login stays with Claude Code" };
  }
  const usedBefore = fs.existsSync(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"));
  const desktop = usedBefore || (ask && findBinary("npx", env) && await ask("Claude Code was not found. Do you use the Claude desktop app? [Y/n] "));
  if (desktop && findBinary("npx", env)) return { found: usedBefore ? "Claude settings on this computer" : "Claude desktop app", action: "Claude Code and the desktop app's Code tab: add the StingyRoute plugin. The first download can take a minute" };
  log(`Claude Code was not found. To use it, install it first: ${INSTALL_CLAUDE}`);
  return {};
}

function codexPlan(env, config) {
  const binary = findBinary("codex", env);
  if (!binary) return {};
  if (!codexUsesChatgpt(binary, env)) return { found: "Codex, not signed in with ChatGPT" };
  if (codexSubEnabled(config)) return { found: "Codex: already set up for your ChatGPT plan", ready: true, codex: true };
  return { found: "Codex, signed in with ChatGPT", action: `Codex: let "${SELF} codex" use your ChatGPT plan. Requests go from this computer straight to OpenAI, whose terms apply`, codex: true };
}

// Resolves to true when something is set up at the end. Without `ask` and without `yes` it only shows the plan.
export async function easySetup({ env = process.env, log = console.log, ask = null, yes = false } = {}) {
  log("Looking for Claude Code, Codex and API keys...");
  const claude = await claudePlan({ env, log, ask });
  const config = loadConfig();
  const codex = codexPlan(env, config);
  const keys = detectProviderKeys(env);
  const providers = config.runtime.zeroConfig ? [] : config.providers.filter((provider) => provider.enabled !== false && resolveApiKey(provider)).map((provider) => provider.id);
  for (const plan of [claude, codex]) if (plan.found) log(`  Found ${plan.found}`);
  if (keys.length) log(`  Found API keys: ${keys.join(", ")}`);
  else if (providers.length) log(`  Found saved API providers: ${providers.join(", ")}`);
  if (claude.note) log(`\n${claude.note}\n`);

  const todo = [claude, codex].filter((plan) => plan.action);
  let ready = Boolean(claude.ready || codex.ready || keys.length || providers.length);
  if (todo.length) {
    log("\nThis will change:");
    for (const plan of todo) log(`  - ${plan.action}`);
    if (!yes && !ask) {
      log(`\nNothing was changed. To go ahead, run: ${SELF} setup --yes`);
      return false;
    }
    if (!yes && !(await ask("\nGo ahead? [Y/n] "))) {
      log("Nothing was changed.");
      return false;
    }
  }

  let failed = false;
  let restart = false;
  const attempt = (work) => {
    try {
      work();
      return true;
    } catch (err) {
      failed = true;
      log(`\n${err.message}`);
      return false;
    }
  };
  if (claude.action) restart = attempt(() => setupClaude({ env, log: () => {} }));
  const codexReady = codex.ready || Boolean(codex.action && attempt(() => enableSubscriptionPassthrough("codex")));
  ready ||= restart || codexReady;

  // Asked once, and only where the plugin is there to do it. A coding agent running --yes does not decide this for the user.
  let explains = config.settings?.explainFirst === true;
  const offer = (restart || claude.ready) && !explains && !explainFirstChosen();
  if (offer && ask) {
    const on = await ask("\nShould Claude tell you in plain words what it will change, and wait for your OK, before it changes files? [Y/n] ");
    if (attempt(() => setExplainFirst(on))) explains = on;
  }

  if (ready) log(todo.length ? "\nDone. What to do now:" : "\nNothing to change. How to use it:");
  if (restart) {
    log("  - Restart Claude Code, or quit and reopen the Claude desktop app. Then use Claude as usual.");
    log('  - To check it, ask Claude: "run echo same three times in a row". The third one should be blocked.');
  } else if (claude.ready) log(`  - Claude Code: use it as usual. See what was saved with: ${SELF} stats`);
  if (explains && (restart || claude.ready)) log(`  - Claude asks you before it changes files. Turn that off with: ${SELF} explain off`);
  else if (offer && !ask) log(`  - Optional: Claude can say in plain words what it will change, and wait for your OK. Turn that on with: ${SELF} explain on`);
  if (codexReady) log(`  - Codex: start it with "${SELF} codex" instead of "codex".`);
  if (keys.length || providers.length) log(`  - API keys: run "${SELF} start", then point your agent at http://127.0.0.1:8787`);
  if (!ready && !failed && !claude.note) log(`\nNothing to set up yet. For agents on free providers or API keys, run: ${SELF} connect`);
  return ready && !failed;
}
