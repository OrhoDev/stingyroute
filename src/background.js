// Runs the proxy in the background and starts it when the user signs in to the computer. It uses each system's normal
// list of startup items, without admin rights, so the user can see it there and switch it off.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, upsertEnvVar } from "./add-provider.js";
import { atomicWriteJson, detectProviderKeys, ensureHome, parseEnv, stingyHome } from "./config.js";
import { nodeCommand } from "./setup-cli.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_FILES = ["bin", "src", "package.json", "providers.json.example", ".env.example", "LICENSE"];
const LABEL = "io.github.orhodev.stingyroute";
const appDir = () => path.join(stingyHome(), "app");
const choiceFile = () => path.join(stingyHome(), "background.json");
const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function run(command, args, extra = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 30_000, ...extra });
  if (result.error || result.status !== 0) throw new Error(`"${path.basename(command)}" failed: ${(result.error?.message || result.stderr || result.stdout || `exit ${result.status}`).trim()}`);
}

// A full path, because a startup item does not see the PATH of a terminal.
function lastingNode(env) {
  const found = nodeCommand(env);
  return path.isAbsolute(found) ? found : process.execPath;
}

// Keys that are only set in a terminal are gone after a restart. Returns the names it saved, and changes no saved key.
export function saveEnvKeys(env = process.env) {
  const file = path.join(stingyHome(), ".env");
  let text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const saved = parseEnv(text);
  const names = detectProviderKeys(env).filter((name) => !saved[name] && !/[\r\n]/.test(env[name].trim()));
  if (!names.length) return [];
  for (const name of names) text = upsertEnvVar(text, name, env[name].trim());
  ensureHome();
  atomicWriteFile(file, text, { secret: true });
  return names;
}

// Where this system keeps the startup item, and how to add and remove it.
export function startupItem({ platform = process.platform, env = process.env, home = os.homedir(), node = lastingNode(env), port, tool = run }) {
  const script = path.join(appDir(), "bin", "stingyroute.js");
  const start = [script, "start", "--port", String(port), "--host", "127.0.0.1"];
  const log = path.join(stingyHome(), "proxy.log");
  if (platform === "win32") {
    const file = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "StingyRoute.lnk");
    const shell = path.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return {
      file,
      // A program with a window would stay in the taskbar, so this one starts the proxy without a window and ends.
      add: () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // The values go in as variables, so nothing in a path can become part of the script.
        tool(shell, ["-NoProfile", "-NonInteractive", "-Command", "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:SR_LINK);$s.TargetPath=$env:SR_NODE;$s.Arguments=$env:SR_ARGS;$s.WorkingDirectory=$env:SR_HOME;$s.WindowStyle=7;$s.Description='Starts StingyRoute';$s.Save()"], {
          env: { ...env, SR_LINK: file, SR_NODE: node, SR_ARGS: `"${path.join(appDir(), "src", "background-entry.js")}" ${port}`, SR_HOME: stingyHome() },
        });
      },
      remove: () => fs.rmSync(file, { force: true }),
      stops: false,
    };
  }
  if (platform === "darwin") {
    const file = path.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array>${[node, ...start].map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key><dict><key>STINGYROUTE_HOME</key><string>${xml(stingyHome())}</string></dict>
  <key>WorkingDirectory</key><string>${xml(stingyHome())}</string>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
    const unload = () => { try { tool("/bin/launchctl", ["bootout", `${domain}/${LABEL}`]); } catch { /* It was not loaded. */ } };
    return {
      file,
      add: () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text, { mode: 0o600 });
        unload();
        tool("/bin/launchctl", ["bootstrap", domain, file]);
      },
      remove: () => { unload(); fs.rmSync(file, { force: true }); },
      stops: true,
    };
  }
  if (platform === "linux") {
    const file = path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "systemd", "user", "stingyroute.service");
    const quote = (text) => `"${String(text).replace(/[\\"]/g, "\\$&").replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
    const text = `[Unit]\nDescription=StingyRoute\n\n[Service]\nExecStart=${[node, ...start].map(quote).join(" ")}\nEnvironment=${quote(`STINGYROUTE_HOME=${stingyHome()}`)}\nStandardOutput=append:${log.replace(/%/g, "%%")}\nStandardError=inherit\n\n[Install]\nWantedBy=default.target\n`;
    return {
      file,
      add: () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text, { mode: 0o600 });
        try {
          tool("systemctl", ["--user", "daemon-reload"]);
          tool("systemctl", ["--user", "enable", "--now", "stingyroute.service"]);
        } catch (err) {
          fs.rmSync(file, { force: true });
          throw new Error(`This Linux system does not offer startup services for users (systemd). Start StingyRoute yourself when you need it. ${err.message}`);
        }
      },
      remove: () => {
        if (fs.existsSync(file)) try { tool("systemctl", ["--user", "disable", "--now", "stingyroute.service"]); } catch { /* It was not running. */ }
        fs.rmSync(file, { force: true });
      },
      stops: true,
    };
  }
  throw new Error("Starting with the computer works on Windows, macOS and Linux.");
}

export const backgroundOn = (options) => fs.existsSync(startupItem({ port: 0, ...options }).file);
export function backgroundChosen() {
  return fs.existsSync(choiceFile());
}
export function noteBackgroundChoice(on) {
  ensureHome();
  atomicWriteJson(choiceFile(), { on });
}

// A copy, because npx clears its own folder.
function copyApp() {
  ensureHome();
  const parent = path.join(stingyHome(), "app.new");
  fs.rmSync(parent, { recursive: true, force: true });
  for (const name of APP_FILES) if (fs.existsSync(path.join(ROOT, name))) fs.cpSync(path.join(ROOT, name), path.join(parent, name), { recursive: true });
  if (path.resolve(ROOT) === path.resolve(appDir())) return fs.rmSync(parent, { recursive: true, force: true });
  fs.rmSync(appDir(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.renameSync(parent, appDir());
}

// Adds the startup item, or brings an existing one up to date, and starts the proxy now.
export async function turnBackgroundOn({ port, start, ...options }) {
  if (!start && !options.tool) start = async () => (await import("./wrapper.js")).ensureProxy({ port, env: { ...process.env, STINGYROUTE_HOME: stingyHome() } });
  copyApp();
  const item = startupItem({ port, ...options });
  item.add();
  noteBackgroundChoice(true);
  // Where the system itself starts it, that has just happened.
  if (!item.stops && start) await start();
  return item;
}
export function turnBackgroundOff(options) {
  const item = startupItem({ port: 0, ...options });
  item.remove();
  noteBackgroundChoice(false);
  return item;
}

const WHERE = { win32: "Windows Settings > Apps > Startup", darwin: "System Settings > General > Login Items", linux: "systemctl --user" };
export async function runBackgroundCli(args, { log = console.log, ...options } = {}) {
  const want = args._[1];
  if (want !== undefined && want !== "on" && want !== "off") throw new Error("Usage: stingyroute background on|off");
  const where = WHERE[options.platform || process.platform];
  if (want === undefined) return void log(`StingyRoute ${backgroundOn(options) ? "starts" : "does not start"} with your computer. Change it with: stingyroute background on|off`);
  if (want === "on") {
    const { loadConfig } = await import("./config.js");
    const { runtime } = loadConfig({ port: args.port });
    const keys = saveEnvKeys(options.env);
    await turnBackgroundOn({ port: runtime.port, ...options });
    log(`StingyRoute now runs in the background and starts when you sign in. Agents reach it at http://127.0.0.1:${runtime.port}`);
    log(`Turn it off with "stingyroute background off", or in ${where}.`);
    if (keys.length) log(`Saved ${keys.join(", ")} in ${path.join(stingyHome(), ".env")}, so they are still there after a restart.`);
  } else {
    const item = turnBackgroundOff(options);
    log(`StingyRoute no longer starts with your computer.${item.stops ? "" : " If it is running now, it stops when you sign out."}`);
  }
}
