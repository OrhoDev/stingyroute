import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createProxyServer } from "../src/server.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";
import { applyInitProviderSelection, defaultExamplePath, freshInstallProfiles, loadConfig, validateConfig } from "../src/config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const example = () => JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8"));

let home;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-ux-"));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function cli(args, env = {}) {
  const base = { ...process.env, STINGYROUTE_HOME: home };
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "PORT", "HOST"]) delete base[name];
  return execFileSync(process.execPath, [BIN, ...args], { cwd: home, env: { ...base, ...env }, encoding: "utf8", stdio: "pipe" });
}

const providersFile = () => path.join(home, "providers.json");
const readProviders = () => JSON.parse(fs.readFileSync(providersFile(), "utf8"));

describe("stingyroute setup", () => {
  it("changes only the one flag in an existing providers.json", () => {
    const custom = {
      settings: { loopThreshold: 7, subscriptionPassthrough: { codex: true, offloadHints: { targetModel: "free" } } },
      profiles: { auto: { waterfall: ["mine"] }, pouncer: { waterfall: ["mine"] } },
      providers: [{ id: "mine", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", isFree: true, note: "keep" }],
      somethingElse: 1,
    };
    fs.writeFileSync(providersFile(), `\uFEFF${JSON.stringify(custom)}`);
    cli(["setup", "claude-sub"]);
    const expected = structuredClone(custom);
    expected.settings.subscriptionPassthrough.claude = true;
    assert.deepEqual(readProviders(), expected);
  });

  it("creates a clean config when there is none and prints the Claude settings", () => {
    const out = cli(["setup", "claude-sub"], { PORT: "9911", ANTHROPIC_API_KEY: "sk-ant-not-printed" });
    const saved = readProviders();
    assert.equal(saved.settings.subscriptionPassthrough.claude, true);
    assert.deepEqual(Object.keys(saved.profiles).sort(), ["auto", "cheap-vision", "free"]);
    validateConfig(saved);
    assert.match(out, /export ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:9911/);
    assert.match(out, /\$env:ANTHROPIC_BASE_URL = "http:\/\/127\.0\.0\.1:9911"/);
    assert.match(out, /CLAUDE_CODE_GATEWAY_HINT_HEADERS=1/);
    assert.match(out, /Do NOT set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN/);
    assert.match(out, /WARNING: set in this shell right now: ANTHROPIC_API_KEY/);
    assert.doesNotMatch(out, /sk-ant-not-printed|—/);
  });

  it("prints the Codex config", () => {
    const out = cli(["setup", "codex-sub"]);
    assert.equal(readProviders().settings.subscriptionPassthrough.codex, true);
    for (const line of ['base_url = "http://127.0.0.1:8787/v1"', 'wire_api = "responses"', "supports_websockets = false", "requires_openai_auth = true"]) {
      assert.ok(out.includes(line), line);
    }
    assert.doesNotMatch(out, /—/);
  });

  it("leaves a damaged file and unknown targets alone", () => {
    fs.writeFileSync(providersFile(), "{ not json");
    assert.throws(() => cli(["setup", "claude-sub"]), /damaged providers\.json/);
    assert.equal(fs.readFileSync(providersFile(), "utf8"), "{ not json");
    assert.throws(() => cli(["setup", "nope"]), /Usage: stingyroute setup/);
  });
});

describe("fresh install profiles", () => {
  it("keeps auto, free and the vision sidecar profile", () => {
    for (const keys of [{ OPENROUTER_API_KEY: "k" }, { ANTHROPIC_API_KEY: "k" }, { DEEPSEEK_API_KEY: "k" }]) {
      const config = applyInitProviderSelection(freshInstallProfiles(example()), keys, {});
      assert.deepEqual(Object.keys(config.profiles).sort(), ["auto", "cheap-vision", "free"]);
      validateConfig(config);
    }
  });
});

describe("dashboard subscription controls", () => {
  let upstream;
  let proxy;

  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
  const close = (server) => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });

  afterEach(async () => {
    if (proxy) await close(proxy);
    if (upstream) await close(upstream);
    proxy = upstream = null;
  });

  it("toggles through POST /api/config and reports the plan limits Anthropic sends", async () => {
    resetMemoryForTests();
    setStatePath(path.join(home, "state.json"));
    upstream = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(429, {
          "content-type": "application/json",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-5h-utilization": "0.42",
        });
        res.end("{}");
      });
    });
    const upstreamPort = await listen(upstream);
    fs.writeFileSync(providersFile(), JSON.stringify(freshInstallProfiles(example())));
    const config = loadConfig({ providersPath: providersFile() });
    Object.assign(config.runtime, { proxyApiKey: "", anthropicPassthroughUrl: `http://127.0.0.1:${upstreamPort}`, blobSpilloverDir: path.join(home, "blobs") });
    proxy = createProxyServer(config);
    const origin = `http://127.0.0.1:${await listen(proxy)}`;
    const save = (subscriptionPassthrough) => fetch(`${origin}/api/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: { subscriptionPassthrough } }),
    });
    const health = async () => (await fetch(`${origin}/health`)).json();

    assert.deepEqual((await health()).subscription, { claude: false, codex: false, offload: false });
    assert.equal((await health()).claudeRateLimit, null);
    assert.equal((await save({ claude: true })).status, 200);
    assert.equal((await save({ offloadHints: { enabled: true, classes: ["auxiliary"], agentTypes: ["Explore"] } })).status, 200);
    assert.deepEqual((await health()).subscription, { claude: true, codex: false, offload: true });
    const saved = readProviders().settings.subscriptionPassthrough;
    assert.deepEqual(saved.offloadHints.classes, ["auxiliary"]);
    assert.deepEqual(saved.offloadHints.agentTypes, ["Explore"]);

    const res = await fetch(`${origin}/v1/messages`, {
      method: "POST",
      headers: { authorization: "Bearer oauth-token", "anthropic-beta": "oauth", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-5-6", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 429);
    const limit = (await health()).claudeRateLimit;
    assert.deepEqual(limit.headers, { status: "rejected", "5h-utilization": "0.42" });
  });
});
