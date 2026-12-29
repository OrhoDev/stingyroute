// Starting with the computer. Only ever in a temporary folder and with a stand-in for the system's own tools.
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { backgroundChosen, backgroundOn, runBackgroundCli, saveEnvKeys, startupItem, turnBackgroundOff, turnBackgroundOn } from "../src/background.js";

let dir;
let saved;
let calls;
const options = (platform, extra = {}) => ({ platform, home: dir, node: "/opt/no de/node", env: { ...process.env, APPDATA: path.join(dir, "appdata"), XDG_CONFIG_HOME: path.join(dir, "config") }, tool: (...call) => calls.push(call), ...extra });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy bg & $x-"));
  saved = process.env.STINGYROUTE_HOME;
  process.env.STINGYROUTE_HOME = path.join(dir, "home");
  calls = [];
});
afterEach(() => {
  if (saved === undefined) delete process.env.STINGYROUTE_HOME;
  else process.env.STINGYROUTE_HOME = saved;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("running in the background", () => {
  it("writes a startup item on macOS and Linux, and takes it away again", async () => {
    for (const [platform, expected] of [["darwin", /<string>\/opt\/no de\/node<\/string>[\s\S]*bg &amp; \$x-[\s\S]*<string>8787<\/string>/], ["linux", /ExecStart="\/opt\/no de\/node" ".*bg & \$\$x-.*" "start" "--port" "8787" "--host" "127\.0\.0\.1"/]]) {
      assert.equal(backgroundOn(options(platform)), false);
      const { file } = await turnBackgroundOn({ port: 8787, ...options(platform) });
      assert.ok(file.startsWith(dir));
      assert.match(fs.readFileSync(file, "utf8"), expected);
      assert.equal(backgroundOn(options(platform)), true);
      assert.ok(fs.existsSync(path.join(process.env.STINGYROUTE_HOME, "app", "src", "server.js")));
      turnBackgroundOff(options(platform));
      assert.equal(fs.existsSync(file), false);
      assert.equal(backgroundChosen(), true);
    }
  });

  it("leaves nothing behind on a Linux system without systemd", async () => {
    const tool = () => { throw new Error("no systemctl"); };
    await assert.rejects(turnBackgroundOn({ port: 8787, ...options("linux", { tool }) }), /does not offer startup services/);
    assert.equal(backgroundOn(options("linux")), false);
  });

  it("makes a real Windows shortcut, with every path kept as it is", { skip: process.platform !== "win32" }, async () => {
    const item = startupItem({ port: 18995, ...options("win32", { node: process.execPath, tool: undefined }) });
    assert.ok(item.file.startsWith(dir));
    item.add();
    const read = spawnSync("powershell.exe", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:SR_LINK);$s.TargetPath;$s.Arguments"], { env: { ...process.env, SR_LINK: item.file }, encoding: "utf8" });
    const [target, args] = read.stdout.trim().split(/\r?\n/);
    assert.equal(target.toLowerCase(), process.execPath.toLowerCase());
    assert.equal(args, `"${path.join(process.env.STINGYROUTE_HOME, "app", "src", "background-entry.js")}" 18995`);
    item.remove();
    assert.equal(fs.existsSync(item.file), false);
  });

  it("saves keys from the terminal, and changes no key that was saved before", () => {
    const file = path.join(process.env.STINGYROUTE_HOME, ".env");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# mine\nGROQ_API_KEY=old\n");
    assert.deepEqual(saveEnvKeys({ GROQ_API_KEY: "new", OPENAI_API_KEY: " abc ", GEMINI_API_KEY: "" }), ["OPENAI_API_KEY"]);
    assert.equal(fs.readFileSync(file, "utf8"), "# mine\nGROQ_API_KEY=old\nOPENAI_API_KEY=abc\n");
    assert.deepEqual(saveEnvKeys({ OPENAI_API_KEY: "abc" }), []);
  });

  it("says how to turn it off", async () => {
    const lines = [];
    const log = (line) => lines.push(line);
    await runBackgroundCli({ _: ["background", "on"], port: 18995 }, { log, ...options("darwin") });
    assert.match(lines.join("\n"), /127\.0\.0\.1:18995[\s\S]*background off[\s\S]*Login Items/);
    await runBackgroundCli({ _: ["background"] }, { log, ...options("darwin") });
    assert.match(lines.at(-1), /^StingyRoute starts with/);
    await runBackgroundCli({ _: ["background", "off"] }, { log, ...options("darwin") });
    assert.match(lines.at(-1), /no longer starts/);
    await assert.rejects(runBackgroundCli({ _: ["background", "maybe"] }, { log }), /Usage/);
  });
});
