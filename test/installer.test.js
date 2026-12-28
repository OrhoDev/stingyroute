// Runs the installers with Node.js already present. The download itself is checked by hand for each pinned version.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (name) => fs.readFileSync(path.join(ROOT, "docs", name), "utf8");
const win = process.platform === "win32";

describe("installers", () => {
  it("pin the same Node.js version, each build with its own checksum", () => {
    const [sh, ps] = [read("install.sh"), read("install.ps1")];
    assert.equal(sh.match(/NODE_VERSION=(v[\d.]+)/)[1], ps.match(/\$version = '(v[\d.]+)'/)[1]);
    const sums = [...`${sh}${ps}`.matchAll(/\b[0-9a-f]{64}\b/g)].map(([sum]) => sum);
    assert.equal(new Set(sums).size, 6);
  });

  it("use a Node.js that is new enough and download nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy install-"));
    try {
      const home = path.join(dir, "home");
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin);
      if (win) fs.writeFileSync(path.join(bin, "npx.cmd"), "@echo npx %*\r\n");
      else fs.writeFileSync(path.join(bin, "npx"), '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
      Object.assign(env, { STINGYROUTE_HOME: home, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) });
      const result = win
        ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "-"], { env, encoding: "utf8", input: `Get-Content -Raw -LiteralPath '${path.join(ROOT, "docs", "install.ps1")}' | Invoke-Expression\n` })
        : spawnSync("sh", [], { env, encoding: "utf8", input: read("install.sh") });
      assert.match(result.stdout, /npx -y "?--package=stingyroute@latest"? stingyroute setup/, result.stderr);
      assert.equal(fs.existsSync(home), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
