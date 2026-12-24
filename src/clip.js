import { spawnSync } from "node:child_process";
import { stdin, stdout, stderr } from "node:process";
import { loadConfig, stingyHome } from "./config.js";
import { optimizeText } from "./optimizer.js";
import path from "node:path";

function loadClipConfig() {
  try {
    return loadConfig();
  } catch {
    return { settings: { singleToolMaxChars: 12000 }, runtime: { blobSpilloverDir: path.join(stingyHome(), "blobs") } };
  }
}

function runCapture(command, args, input) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    input,
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `${command} failed`);
  return result.stdout || "";
}

function commandExists(command) {
  const probe = process.platform === "win32" ? "where" : "which";
  const result = spawnSync(probe, [command], { encoding: "utf8", shell: false, windowsHide: true });
  return result.status === 0;
}

const WIN_UTF8 = "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8";

export function clipboardReadCommand() {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", `${WIN_UTF8}; $text = Get-Clipboard -Raw; if ($null -eq $text) { $text = '' }; [Console]::Out.Write($text)`],
    };
  }
  if (process.platform === "darwin") return { command: "pbpaste", args: [] };
  if (commandExists("wl-paste")) return { command: "wl-paste", args: ["--no-newline"] };
  if (commandExists("xclip")) return { command: "xclip", args: ["-selection", "clipboard", "-o"] };
  if (commandExists("xsel")) return { command: "xsel", args: ["--clipboard", "--output"] };
  throw new Error("No clipboard tool found. Install wl-clipboard, xclip, or xsel.");
}

export function clipboardWriteCommand() {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", `${WIN_UTF8}; $text = [Console]::In.ReadToEnd(); if ([string]::IsNullOrEmpty($text)) { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::Clear() } else { Set-Clipboard -Value $text }`],
      inputViaStdin: true,
    };
  }
  if (process.platform === "darwin") return { command: "pbcopy", args: [], inputViaStdin: true };
  if (commandExists("wl-copy")) return { command: "wl-copy", args: [], inputViaStdin: true };
  if (commandExists("xclip")) return { command: "xclip", args: ["-selection", "clipboard", "-i"], inputViaStdin: true };
  if (commandExists("xsel")) return { command: "xsel", args: ["--clipboard", "--input"], inputViaStdin: true };
  throw new Error("No clipboard tool found. Install wl-clipboard, xclip, or xsel.");
}

export function readClipboard() {
  const spec = clipboardReadCommand();
  return runCapture(spec.command, spec.args);
}

export function writeClipboard(text) {
  const spec = clipboardWriteCommand();
  runCapture(spec.command, spec.args, String(text ?? ""));
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export function slimClipText(text, options = {}, config = loadClipConfig()) {
  const kind = options.kind || "auto";
  return optimizeText(text, {
    contentKind: kind,
    compression: options.mode || "aggressive",
    redact: options.redact !== false,
    maxChars: options.maxChars || 0,
    blobDir: config.runtime?.blobSpilloverDir,
  });
}

export async function runClipCli(args) {
  const input = args.stdin ? await readStdin() : readClipboard();
  if (!String(input || "").length) {
    stderr.write("clip: empty input\n");
    if (args.stdout) stdout.write("");
    return 0;
  }
  const optimized = slimClipText(input, {
    kind: args.kind || "auto",
    mode: args.mode || "aggressive",
    redact: !args.noRedact,
    maxChars: args.maxChars,
  });
  stderr.write(`clip: ${optimized.contentKind} ${optimized.rawChars}->${optimized.text.length} chars${optimized.redacted ? " redacted" : ""}\n`);
  if (args.dryRun) {
    if (args.stdout) stdout.write(optimized.text);
    return 0;
  }
  if (args.stdout) stdout.write(optimized.text);
  else writeClipboard(optimized.text);
  return 0;
}
