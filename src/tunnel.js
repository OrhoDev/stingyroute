import { spawn } from "node:child_process";
import { findProgram } from "./find-binary.js";

export function cloudflaredInstallHelp() {
  return [
    "cloudflared was not found in PATH.",
    "Install it, then retry stingyroute start --tunnel:",
    "  Windows: winget install Cloudflare.cloudflared",
    "  macOS:   brew install cloudflared",
    "  Debian:  sudo apt install cloudflared",
  ].join("\n");
}

export function findCloudflared() {
  return findProgram("cloudflared") !== null;
}

export function startTunnel(port) {
  return new Promise((resolve, reject) => {
    const cloudflared = findProgram("cloudflared");
    if (!cloudflared) return reject(new Error("cloudflared was not found in PATH"));
    const child = spawn(cloudflared, ["tunnel", "--url", `http://127.0.0.1:${port}`], {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
    });
    let settled = false;
    const onData = (buf) => {
      const text = buf.toString("utf8");
      process.stderr.write(text);
      const match = text.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !settled) {
        settled = true;
        resolve({ child, url: match[0] });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      if (!settled) reject(err);
    });
    child.on("exit", (code) => {
      if (!settled) reject(new Error(`cloudflared exited with code ${code}`));
    });
    setTimeout(() => {
      if (!settled) {
        child.kill("SIGTERM");
        reject(new Error("Timed out waiting for cloudflared URL"));
      }
    }, 30000).unref();
  });
}

export function stopTunnel(child) {
  if (!child || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Child may already have exited.
  }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Best-effort forced stop.
      }
    }
  }, 2000);
  if (typeof timer.unref === "function") timer.unref();
}
