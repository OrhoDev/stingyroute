// Really starts with the computer's own tools. Only on GitHub's throwaway machines, never on somebody's own computer.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "stingyroute.js");
const PORT = "18961";

describe("starting with a real computer", { skip: process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted" }, () => {
  it("runs in the background, comes back with the system's own start command, and turns off", async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy real-"));
    const env = { ...process.env, STINGYROUTE_HOME: home, STINGYROUTE_NO_UPDATE_CHECK: "1" };
    if (process.platform === "linux") {
      env.XDG_RUNTIME_DIR ||= `/run/user/${process.getuid()}`;
      spawnSync("sudo", ["-n", "loginctl", "enable-linger", os.userInfo().username]);
    }
    const cli = (...args) => spawnSync(process.execPath, [BIN, ...args, "--port", PORT], { env, encoding: "utf8", timeout: 60_000 });
    const up = async (want) => {
      for (let i = 0; i < 100; i += 1) {
        const ok = await fetch(`http://127.0.0.1:${PORT}/health`).then((res) => res.ok, () => false);
        if (ok === want) return true;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return false;
    };
    const log = () => { try { return fs.readFileSync(path.join(home, "proxy.log"), "utf8"); } catch { return "no log"; } };
    t.after(() => { cli("background", "off"); });

    const on = cli("background", "on");
    assert.equal(on.status, 0, on.stderr);
    assert.ok(await up(true), log());
    assert.match(cli("background").stdout, /starts with your computer/);

    if (process.platform !== "win32") {
      // What happens at the next sign-in: the system starts it again from its own list.
      const restart = process.platform === "darwin"
        ? ["launchctl", ["kickstart", "-k", `gui/${process.getuid()}/io.github.orhodev.stingyroute`]]
        : ["systemctl", ["--user", "restart", "stingyroute.service"]];
      const again = spawnSync(...restart, { env, encoding: "utf8", timeout: 60_000 });
      assert.equal(again.status, 0, again.stderr);
      assert.ok(await up(true), log());
    }

    const off = cli("background", "off");
    assert.equal(off.status, 0, off.stderr);
    if (process.platform !== "win32") assert.ok(await up(false), "it stops when it is turned off");
    assert.match(cli("background").stdout, /does not start/);
    t.diagnostic(`really started and stopped on ${process.platform}`);
  });
});
