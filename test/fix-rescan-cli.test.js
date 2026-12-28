import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleHookEvent, printHookConfig } from "../src/hook.js";
import { looksSensitiveReviewPath, reviewLocal } from "../src/mcp.js";
import { saveProviderFiles } from "../src/add-provider.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz";

function parsePrintedConfig(target) {
  return JSON.parse(printHookConfig(target).split("\n").slice(2).join("\n"));
}

function runHookCli(home, target, event, input) {
  return spawnSync(process.execPath, [BIN, "hook", "--target", target, event], {
    input,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
    env: { ...process.env, STINGYROUTE_HOME: home },
  });
}

function sampleProviders() {
  return {
    settings: { requestTimeoutMs: 5000 },
    profiles: { auto: { waterfall: [] } },
    providers: [],
  };
}

describe("fix rescan cli", () => {
  let home;
  let config;
  let previousHome;
  let previousCwd;

  before(() => {
    previousHome = process.env.STINGYROUTE_HOME;
    previousCwd = process.cwd();
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-cli-"));
    process.env.STINGYROUTE_HOME = home;
    fs.writeFileSync(
      path.join(home, "providers.json"),
      JSON.stringify({
        settings: { singleToolMaxChars: 12000, loopThreshold: 3, loopAllowlist: ["wait"] },
        profiles: { auto: { waterfall: ["mock"] } },
        providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "mock", isFree: true }],
      }),
    );
    config = {
      settings: { singleToolMaxChars: 12000, loopThreshold: 3, loopAllowlist: ["wait"], requestTimeoutMs: 2000 },
      profiles: { auto: { waterfall: ["mock"] } },
      runtime: { blobSpilloverDir: path.join(home, "blobs"), port: 9, proxyApiKey: "" },
    };
  });

  beforeEach(() => {
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    fs.rmSync(path.join(home, "hook-loops.json.lock"), { force: true });
    fs.rmSync(path.join(home, "hook-state.json"), { force: true });
  });

  after(() => {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.STINGYROUTE_HOME;
    else process.env.STINGYROUTE_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("H5 keeps nested __proto__ mode safe vs destroy distinct after redact copy", () => {
    const nestedDestroy = JSON.parse('{"cmd":"go","__proto__":{"mode":"destroy"}}');
    const nestedSafe = JSON.parse('{"cmd":"go","__proto__":{"mode":"safe"}}');
    assert.equal(Object.prototype.hasOwnProperty.call(nestedDestroy, "__proto__"), true);
    assert.equal(Object.prototype.hasOwnProperty.call(nestedSafe, "__proto__"), true);

    const result = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: {
        tool_name: "Bash",
        tool_response: {
          stdout: `token ${SECRET}`,
          destroy: nestedDestroy,
          safe: nestedSafe,
          parts: [nestedSafe, nestedDestroy],
        },
      },
      config,
      persistMetrics: false,
    });

    const cleaned = result.stdout?.hookSpecificOutput?.updatedToolOutput;
    assert.equal(typeof cleaned, "object");
    assert.match(String(cleaned.stdout), /REDACTED_SECRET/);
    assert.equal(String(cleaned.stdout).includes(SECRET), false);

    for (const [label, value, mode] of [
      ["destroy", cleaned.destroy, "destroy"],
      ["safe", cleaned.safe, "safe"],
      ["parts-safe", cleaned.parts[0], "safe"],
      ["parts-destroy", cleaned.parts[1], "destroy"],
    ]) {
      assert.equal(Object.getPrototypeOf(value), Object.prototype, `${label} prototype`);
      assert.equal(Object.prototype.hasOwnProperty.call(value, "__proto__"), true, `${label} own __proto__`);
      assert.equal(value.cmd, "go", `${label} cmd`);
      assert.equal(value.mode, undefined, `${label} must not inherit mode from a polluted prototype`);
      assert.equal(value.__proto__.mode, mode, `${label} own __proto__.mode`);
    }

    assert.equal(cleaned.safe.__proto__.mode, "safe");
    assert.equal(cleaned.destroy.__proto__.mode, "destroy");
    assert.notEqual(cleaned.safe.__proto__.mode, cleaned.destroy.__proto__.mode);
    const encoded = JSON.stringify(cleaned);
    assert.match(encoded, /"safe":\{"cmd":"go","__proto__":\{"mode":"safe"\}\}/);
    assert.match(encoded, /"destroy":\{"cmd":"go","__proto__":\{"mode":"destroy"\}\}/);
  });

  it("H6 strips NTFS stream suffixes so .env::$DATA and sibling secret names stay blocked", async () => {
    const sensitive = [
      ".env",
      ".env::$DATA",
      ".env:hidden",
      ".env::$data",
      "credentials.json::$DATA",
      ".npmrc::$DATA",
      ".netrc::$DATA",
      "providers.json::$DATA",
      path.join("workspace", ".env::$DATA"),
      "C:\\workspace\\.env::$DATA",
    ];
    for (const filePath of sensitive) {
      assert.equal(looksSensitiveReviewPath(filePath), true, filePath);
    }
    assert.equal(looksSensitiveReviewPath("notes.md"), false);
    assert.equal(looksSensitiveReviewPath("notes.md::$DATA"), false);
    assert.equal(looksSensitiveReviewPath("file:stream:extra"), true, "remaining colon in basename is rejected");

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-h6-"));
    const previous = process.cwd();
    process.chdir(workspace);
    const adsNotes = [];
    try {
      const files = {
        ".env": "PASSWORD=hunter2-plain\n",
        "credentials.json": "{\"password\":\"hunter2-plain\"}\n",
        ".npmrc": "//registry.npmjs.org/:_authToken=hunter2-plain\n",
        ".netrc": "machine example login user password hunter2-plain\n",
        "providers.json": "{\"providers\":[],\"secret\":\"hunter2-plain\"}\n",
        "notes.md": "safe notes\n",
      };
      for (const [name, contents] of Object.entries(files)) {
        fs.writeFileSync(path.join(workspace, name), contents);
      }

      await assert.rejects(
        () => reviewLocal({ target: "file", path: path.join(workspace, ".env") }, config),
        /sensitive|rejected/i,
      );

      const adsTargets = [
        ".env::$DATA",
        "credentials.json::$DATA",
        ".npmrc::$DATA",
        ".netrc::$DATA",
        "providers.json::$DATA",
      ];
      for (const name of adsTargets) {
        const adsPath = path.join(workspace, name);
        let adsReadable = false;
        try {
          fs.realpathSync(adsPath);
          fs.readFileSync(adsPath, "utf8");
          adsReadable = true;
        } catch (err) {
          adsNotes.push(`${name}: ADS unavailable (${err.code || err.message})`);
        }
        if (!adsReadable) continue;
        await assert.rejects(
          () => reviewLocal({ target: "file", path: adsPath }, config),
          /sensitive|rejected/i,
          name,
        );
      }

      if (adsNotes.length) {
        assert.equal(typeof looksSensitiveReviewPath, "function");
        for (const name of adsTargets) {
          assert.equal(looksSensitiveReviewPath(name), true, `sanitizer fallback for ${name}`);
        }
      }
    } finally {
      process.chdir(previous);
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("H7 emits the loop deny even when damaged hook-state.json makes metrics throw", () => {
    const payload = {
      session_id: "h7-metrics",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    };
    handleHookEvent({ target: "claude", event: "pre-tool", payload, config, persistMetrics: true });
    handleHookEvent({ target: "claude", event: "pre-tool", payload, config, persistMetrics: true });
    fs.writeFileSync(path.join(home, "hook-state.json"), "{broken");

    const decided = handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload,
      config,
      persistMetrics: true,
    });
    assert.equal(decided.stdout.hookSpecificOutput.permissionDecision, "deny");
    assert.match(decided.stdout.hookSpecificOutput.permissionDecisionReason, /BLOCKED by StingyRoute/);

    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    fs.rmSync(path.join(home, "hook-state.json"), { force: true });
    const raw = JSON.stringify(payload);
    assert.equal(runHookCli(home, "claude", "pre-tool", raw).stdout.trim(), "{}");
    assert.equal(runHookCli(home, "claude", "pre-tool", raw).stdout.trim(), "{}");
    fs.writeFileSync(path.join(home, "hook-state.json"), "{broken");
    const third = runHookCli(home, "claude", "pre-tool", raw);
    assert.equal(third.status, 0);
    const parsed = JSON.parse(third.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.equal(third.stdout.trim() === "{}", false);
    assert.equal(fs.readFileSync(path.join(home, "hook-state.json"), "utf8"), "{broken");
  });

  it("H8 prints PowerShell-safe quoted hook commands for Cursor and Copilot", () => {
    const cursor = parsePrintedConfig("cursor");
    const copilot = parsePrintedConfig("copilot");
    const claude = parsePrintedConfig("claude");
    const cursorCmd = cursor.hooks.preToolUse[0].command;
    const copilotPs = copilot.hooks.preToolUse[0].powershell;
    const copilotBash = copilot.hooks.preToolUse[0].bash;
    const claudeCmd = claude.hooks.PreToolUse[0].hooks[0].command;

    assert.match(cursorCmd, /hook --target cursor pre-tool/);
    assert.match(copilotPs, /hook --target copilot pre-tool/);
    assert.match(copilotBash, /hook --target copilot pre-tool/);
    assert.equal(cursorCmd.includes(BIN) || cursorCmd.includes(BIN.replace(/\\/g, "/")), true);
    assert.equal(copilotPs.includes(BIN) || copilotPs.includes(BIN.replace(/\\/g, "/")), true);

    if (process.platform === "win32") {
      assert.match(cursorCmd, /^& "/);
      assert.match(copilotPs, /^& "/);
      assert.match(cursorCmd, /^& "[^"]+" "[^"]*stingyroute\.js" hook --target cursor pre-tool$/);
      assert.match(copilotPs, /^& "[^"]+" "[^"]*stingyroute\.js" hook --target copilot pre-tool$/);
      assert.equal(copilotBash.startsWith("& "), false);
      assert.equal(claudeCmd.startsWith("& "), true);
      if (/\s/.test(process.execPath) || /\s/.test(BIN)) {
        assert.match(cursorCmd, /^& ".+" ".+" hook --target cursor pre-tool$/);
        assert.match(copilotPs, /^& ".+" ".+" hook --target copilot pre-tool$/);
      }
    } else {
      assert.equal(cursorCmd.startsWith("& "), false);
      assert.match(copilotBash, /hook --target copilot pre-tool/);
    }
  });

  it("M8 parses hook stdin JSON that starts with a UTF-8 BOM", () => {
    const payload = {
      session_id: "m8-bom",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
    };
    const bomInput = `\uFEFF${JSON.stringify(payload)}`;
    const first = runHookCli(home, "claude", "pre-tool", bomInput);
    assert.equal(first.status, 0);
    assert.equal(first.stdout.trim(), "{}");
    assert.doesNotMatch(first.stderr, /Unexpected token|not valid JSON|JSON/i);

    const second = runHookCli(home, "claude", "pre-tool", bomInput);
    assert.equal(second.stdout.trim(), "{}");
    const third = runHookCli(home, "claude", "pre-tool", bomInput);
    const parsed = JSON.parse(third.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /BLOCKED by StingyRoute/);
  });

  it("M9 rejects add-provider API keys that contain control characters", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-rescan-m9-"));
    const providersPath = path.join(dir, "providers.json");
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(providersPath, `${JSON.stringify(sampleProviders(), null, 2)}\n`);
    fs.writeFileSync(envPath, "KEEP_API_KEY=keep-secret\n");
    const provider = {
      id: "ctrl-provider",
      dialect: "openai",
      baseUrl: "https://example.test/v1",
      apiKeyEnv: "CTRL_API_KEY",
      model: "mock",
      isFree: true,
    };

    try {
      for (const apiKey of ["good\nEVIL=1", "good\rEVIL=1", "good\0key", "good\u2028key", "good\u007fkey"]) {
        assert.throws(
          () => saveProviderFiles({
            providersPath,
            envPath,
            provider,
            apiKey,
            apiKeyEnv: "CTRL_API_KEY",
            profileNames: [],
            position: "end",
            overwrite: false,
          }),
          /control|invalid/i,
          JSON.stringify(apiKey),
        );
        const envText = fs.readFileSync(envPath, "utf8");
        assert.equal(envText.includes("EVIL=1"), false);
        assert.equal(envText.includes("CTRL_API_KEY="), false);
        assert.match(envText, /^KEEP_API_KEY=keep-secret$/m);
        const saved = JSON.parse(fs.readFileSync(providersPath, "utf8"));
        assert.equal(saved.providers.some((item) => item.id === "ctrl-provider"), false);
      }

      saveProviderFiles({
        providersPath,
        envPath,
        provider,
        apiKey: "plain-safe-key",
        apiKeyEnv: "CTRL_API_KEY",
        profileNames: [],
        position: "end",
        overwrite: false,
      });
      assert.match(fs.readFileSync(envPath, "utf8"), /^CTRL_API_KEY=plain-safe-key$/m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
