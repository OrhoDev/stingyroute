// `stingyroute setup`: finds what is on this computer, shows the plan, asks, then does it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backgroundChosen, backgroundOn, noteBackgroundChoice, saveEnvKeys, turnBackgroundOn } from "./background.js";
import { detectProviderKeys, explainFirstChosen, loadConfig, resolveApiKey, setAskInChat, setExplainFirst } from "./config.js";
import { findBinary, missingInWsl } from "./find-binary.js";
import { SELF, codexPluginState, hasManualCodexHooks, hasManualHooks, pluginState, setupClaude, setupCodex } from "./setup-cli.js";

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

function codexPlan(env) {
  const binary = findBinary("codex", env);
  if (!binary) return {};
  if (hasManualCodexHooks(env)) return { found: "Codex: StingyRoute's hooks are already in its settings", ready: true };
  const state = codexPluginState(binary, env);
  if (state === "current") return { found: "Codex: already set up", ready: true, binary };
  return { found: "Codex", binary, action: state === "old" ? "Codex: update the StingyRoute plugin" : "Codex: add the StingyRoute plugin. It stops repeated tool calls. Your login stays with Codex" };
}

// Resolves to true when something is set up at the end. Without `ask` and without `yes` it only shows the plan.
export async function easySetup({ env = process.env, log = console.log, ask = null, yes = false, startup = {} } = {}) {
  log("Looking for Claude Code, Codex and API keys...");
  const claude = await claudePlan({ env, log, ask });
  const config = loadConfig();
  const codex = codexPlan(env);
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
  const codexAdded = Boolean(codex.action && attempt(() => setupCodex(codex.binary, env)));
  const codexReady = codex.ready || codexAdded;
  ready ||= restart || codexReady;

  // Asked once, and only where the plugin is there to do it. A coding agent running --yes does not decide this for the user.
  let explains = config.settings?.explainFirst === true;
  const offer = (restart || claude.ready || codexReady) && !explains && !explainFirstChosen();
  if (offer && ask) {
    const on = await ask(`\nTurn on the safety net? (recommended)\n  - ${claude.found ? "Claude" : "Codex"} tells you in plain words what it will change, and waits for your OK.\n  - StingyRoute keeps a copy of your files first, so you can say "undo that".\n[Y/n] `);
    if (attempt(() => setExplainFirst(on))) explains = on;
  }

  // Only agents with API keys need the proxy, so nobody else is asked. An existing startup item is brought up to date.
  let background = backgroundOn({ env, ...startup });
  const proxied = keys.length || providers.length;
  // Off unless the user types yes, because an agent that nobody watches would stop at the question.
  let chatAsks = config.settings?.askInChat === true;
  if (proxied && ask && !chatAsks && !explainFirstChosen({ name: "askInChat" })) {
    const on = await ask("\nShould your other agents, the ones with API keys, ask in their chat before something that is hard to undo, such as deleting a folder? An agent that runs with nobody watching would stop at that question. [y/N] ", false);
    if (attempt(() => setAskInChat(on))) chatAsks = on;
  }
  if (proxied && ask && !background && !backgroundChosen()) {
    if (await ask("\nShould StingyRoute run in the background and start with your computer, so agents with API keys can always reach it? This keeps your API keys in its folder on this computer. [Y/n] ")) background = "new";
    else attempt(() => noteBackgroundChoice(false));
  }
  if (background) {
    try {
      if (background === "new") saveEnvKeys(env);
      await turnBackgroundOn({ port: config.runtime.port, env, ...startup });
    } catch (err) {
      failed = true;
      background = false;
      log(`\n${err.message}`);
    }
  }

  if (ready) log(todo.length ? "\nDone. What to do now:" : "\nNothing to change. How to use it:");
  if (restart) {
    log("  - Restart Claude Code, or quit and reopen the Claude desktop app. Then use Claude as usual.");
    log('  - To check it, ask Claude: "run echo same three times in a row". The third one should be blocked.');
  } else if (claude.ready) log(`  - Claude Code: use it as usual. See what was saved with: ${SELF} stats`);
  if (codexAdded) {
    log('  - Codex: start it as usual. The first time, type "/hooks" and trust the StingyRoute hooks. Codex asks for that again after an update.');
  } else if (codexReady) log("  - Codex: use it as usual.");
  if (explains && (restart || claude.ready || codexReady)) log(`  - ${claude.found && codexReady ? "Claude and Codex ask" : claude.found ? "Claude asks" : "Codex asks"} you before changing files. If something goes wrong, say "undo that". Turn this off with: ${SELF} explain off`);
  else if (offer && !ask) log(`  - Recommended, ask the user first: ${claude.found ? "Claude" : "Codex"} says in plain words what it will change and waits for an OK, and changes can be undone. Turn that on with: ${SELF} explain on`);
  if (background) log(`  - API keys: StingyRoute runs in the background. Point your agent at http://127.0.0.1:${config.runtime.port}. Turn that off with: ${SELF} background off`);
  else if (proxied) log(`  - API keys: run "${SELF} start", then point your agent at http://127.0.0.1:${config.runtime.port}`);
  if (chatAsks && proxied) log(`  - Other agents ask in their chat before something hard to undo. Answer yes to go ahead. Turn this off with: ${SELF} explain agents off`);
  if (!ready && !failed && !claude.note) log(`\nNothing to set up yet. For agents on free providers or API keys, run: ${SELF} connect`);
  return ready && !failed;
}
