import { spawn, spawnSync } from "node:child_process";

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
  const probe = spawnSync(process.platform === "win32" ? "where" : "which", ["cloudflared"], { encoding: "utf8" });
  return probe.status === 0;
}

export function startTunnel(port) {
  return new Promise((resolve, reject) => {
    const child = spawn("cloudflared", ["tunnel", "--url", `http://127.0.0.1:${port}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    const onData = (buf) => {
      const text = buf.toString("utf8");
      process.stderr.write(text);
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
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
  child.kill("SIGTERM");
}
