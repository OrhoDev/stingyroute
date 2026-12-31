import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PROVIDER_KEY_NAMES, detectProviderKeys, loadConfig, zeroConfigNotice, enableSubscriptionPassthrough } from "../src/config.js";
import { runtimeSnippets } from "../src/runtime-setup.js";
import { renderReceipt } from "../src/receipt.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// No provider keys, port or proxy key from the developer's own shell.
function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(port|host|proxy_api_key|anthropic_.*|openai_.*|.*_api_key)$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function run(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, cwd: env.STINGYROUTE_HOME });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const ascii = (text) => assert.match(text, /^[\x20-\x7e\r\n]*$/);

let home;
const saved = {};

before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-dx-"));
  for (const name of [...PROVIDER_KEY_NAMES, "STINGYROUTE_HOME"]) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.STINGYROUTE_HOME = home;
});

after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function withKeys(keys, fn) {
  for (const name of keys) process.env[name] = `secret-${name}`;
  try {
    return fn();
  } finally {
    for (const name of keys) delete process.env[name];
  }
}

const enabled = (config) => config.providers.filter((provider) => provider.enabled !== false).map((provider) => provider.id).sort();

describe("zero-config first run", () => {
  it("enables only the providers whose keys are set, with a usable auto profile for each key", () => {
    const expected = {
      ANTHROPIC_API_KEY: "anthropic-paid",
      OPENAI_API_KEY: "openai-paid",
      OPENROUTER_API_KEY: "openrouter-paid",
      GEMINI_API_KEY: "gemini-free",
    };
    for (const [name, id] of Object.entries(expected)) {
      const config = withKeys([name], () => loadConfig());
      assert.ok(enabled(config).includes(id), name);
      assert.ok(config.profiles.auto.waterfall.some((item) => enabled(config).includes(item)), name);
      assert.deepEqual(config.runtime.zeroConfig.keys, [name]);
      assert.doesNotMatch(JSON.stringify(config), /secret-/, "keys stay in the environment");
      assert.doesNotMatch(zeroConfigNotice(config), /secret-/);
      assert.ok(zeroConfigNotice(config).includes(name));
    }
    assert.equal(fs.existsSync(path.join(home, "providers.json")), false, "nothing is written");
  });

  it("does not add Anthropic to the waterfall where OpenAI already serves", () => {
    const config = withKeys(["ANTHROPIC_API_KEY", "OPENAI_API_KEY"], () => loadConfig());
    assert.ok(config.profiles.auto.waterfall.includes("openai-paid"));
    assert.ok(!config.profiles.auto.waterfall.includes("anthropic-paid"));
    assert.ok(enabled(config).includes("anthropic-paid"), "claude- models still pass through");
  });

  it("asks for init only when there is no key", () => {
    assert.deepEqual(detectProviderKeys({ OPENAI_API_KEY: "  " }), []);
    assert.match(zeroConfigNotice(loadConfig()), /stingyroute init/);
  });

  it("leaves an existing providers.json alone, and keeps the keys' providers when setup creates one", () => {
    const own = fs.mkdtempSync(path.join(home, "own-"));
    process.env.STINGYROUTE_HOME = own;
    try {
      withKeys(["OPENAI_API_KEY"], () => enableSubscriptionPassthrough("claude"));
      const config = withKeys(["GEMINI_API_KEY"], () => loadConfig());
      assert.equal(config.runtime.zeroConfig, null);
      assert.ok(enabled(config).includes("openai-paid"));
      assert.ok(!enabled(config).includes("gemini-free"));
    } finally {
      process.env.STINGYROUTE_HOME = home;
    }
  });

  it("wrappers stop with the init hint when there is no key and no proxy", async () => {
    const bin = fs.mkdtempSync(path.join(home, "bin-"));
    fs.writeFileSync(path.join(bin, process.platform === "win32" ? "claude.cmd" : "claude"), "", { mode: 0o755 });
    const env = cleanEnv({ STINGYROUTE_HOME: home });
    for (const key of Object.keys(env)) if (key.toLowerCase() === "path") delete env[key];
    env.PATH = bin;
    const result = await run(["--port", String(await freePort()), "claude"], env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No providers\.json and no provider API key[\s\S]*stingyroute init/);
  });
});

describe("setup freefall and browser-use", () => {
  it("prints the env vars and the limits", async () => {
    const env = cleanEnv({ STINGYROUTE_HOME: home });
    const freefall = await run(["setup", "freefall"], env);
    assert.equal(freefall.code, 0, freefall.stderr);
    assert.match(freefall.stdout, /^FREEFALL_ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8787$/m);
    assert.match(freefall.stdout, /^FREEFALL_OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:8787\/v1$/m);
    assert.match(freefall.stdout, /^FREEFALL_OPENROUTER_BASE_URL=http:\/\/127\.0\.0\.1:8787\/v1$/m);
    assert.match(freefall.stdout, /WebSocket mode is not proxied/);
    const browser = await run(["--port", "9100", "setup", "browser-use"], env);
    assert.equal(browser.code, 0, browser.stderr);
    assert.match(browser.stdout, /^OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:9100\/v1$/m);
    assert.match(browser.stdout, /^ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:9100$/m);
    assert.match(browser.stdout, /^PROXY_API_KEY=/m);
    assert.match(browser.stdout, /non-retryable/);
    const help = await run(["help", "all"], env);
    assert.match(help.stdout, /freefall or browser-use/);
    assert.match(help.stdout, /receipt/);
    for (const text of [freefall.stdout, browser.stdout, help.stdout]) ascii(text);
  });

  it("shows its version, a short help, and every command on request", async () => {
    const env = cleanEnv({ STINGYROUTE_HOME: home });
    const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const word of ["--version", "-v", "version"]) assert.equal((await run([word], env)).stdout, `${version}\n`);
    for (const words of [[], ["help"], ["--help"]]) {
      const { stdout } = await run(words, env);
      assert.match(stdout, /^StingyRoute [\d.]+: a safety net/);
      assert.match(stdout, /stingyroute undo/);
      assert.match(stdout, /stingyroute help all/);
      assert.ok(stdout.split("\n").length < 20);
    }
  });

  it("prints a browser-use 1.0 snippet without default_headers, and keeps the 0.x settings apart", () => {
    const text = runtimeSnippets("http://127.0.0.1:9100")["browser-use"].join("\n");
    const [one, zero] = text.split("browser-use 0.x.");
    assert.match(one, /^from browser_use import Agent, Browser, ChatOpenAI$/m);
    assert.match(one, /ChatOpenAI\(model="auto", base_url="http:\/\/127\.0\.0\.1:9100\/v1", api_key="stingyroute"\)$/m);
    assert.match(one, /browser=Browser\("chromium"\)\)/);
    assert.doesNotMatch(one, /default_headers=/);
    assert.match(one, /"x-stingyroute-client": "browser-use"/);
    assert.match(zero, /^OPENAI_BASE_URL=/m);
    assert.match(zero, /default_headers=/);
    ascii(text);
  });

  it("is listed in the docs", () => {
    assert.ok(runtimeSnippets().freefall && runtimeSnippets()["browser-use"]);
    for (const file of ["README.md", "docs/docs.html", "docs/install.txt"]) {
      const text = fs.readFileSync(path.join(ROOT, file), "utf8");
      assert.match(text, /freefall/, file);
      assert.match(text, /browser-use/, file);
    }
  });
});

describe("receipt", () => {
  const stats = {
    ok: true,
    totals: { paidSpendUsd: 1.5, allCacheHitRate: 0.812, requests: 12, loopsBlocked: 2 },
    today: { paidSpendUsd: 0.25 },
    savings: { shadowBill: { usd: 4 }, netSaved: { usd: 0.5 } },
    cacheBusts: [{}, {}, {}],
    toolCost: { topCalls: [{ name: "mcp__db__qu\u00e9ry\u001b[31m", totalUsd: 0.0123, resultTokens: 4200 }] },
    mcp: { findings: [{ message: "MCP server github loads 40 tools upfront, about 12000 tokens on every turn. Consider deferring or disabling it." }] },
    computerUse: { totals: { screenshotsSent: 9, uniqueScreenshots: 4, imageShareOfInputTokens: 0.4 } },
    agentGuard: { stops: [{}] },
  };

  it("prints every section in narrow plain ASCII", () => {
    const text = renderReceipt(stats);
    ascii(text);
    for (const line of text.split("\n")) assert.ok(line.length <= 60, line);
    assert.match(text, /Paid spend +\$1\.50/);
    assert.match(text, /Shadow bill \(list price\) +\$4\.00/);
    assert.match(text, /Est\. net savings +\$0\.5000/);
    assert.match(text, /Cache hit rate +81\.2%/);
    assert.match(text, /Cache busts \(recent\) +3/);
    assert.match(text, /mcp__db__qu\?ry/);
    assert.match(text, /MCP server github/);
    assert.match(text, /Sent \/ unique +9 \/ 4/);
    assert.match(text, /Image share of input tokens +40\.0%/);
    assert.match(text, /Guard stops +1/);
    assert.match(text, /Loops blocked \(all time\) +2/);
  });

  it("shows Claude and Codex subscription turns under Requests, only when there are any", () => {
    const text = renderReceipt({ ok: true, totals: { requests: 0, claudeSubRequests: 1200, codexSubRequests: 34 } });
    assert.match(text, /Requests +0\n +Subscription turns +1,234\n/);
    assert.match(renderReceipt({ ok: true, totals: { claudeSubRequests: 3 } }), /Subscription turns +3/);
    assert.match(renderReceipt({ ok: true, totals: { codexSubRequests: 2 } }), /Subscription turns +2/);
    assert.doesNotMatch(renderReceipt(stats), /Subscription turns/);
  });

  it("says unmeasured instead of 0.0% when no screenshot could be estimated", () => {
    const share = (totals) => renderReceipt({ ok: true, totals: {}, computerUse: { totals: { screenshotsSent: 2, ...totals } } });
    assert.match(share({ imageTokens: 0, unmeasuredImages: 2, imageShareOfInputTokens: 0 }), /Image share of input tokens +unmeasured/);
    assert.match(share({ imageTokens: 516, unmeasuredImages: 1, imageShareOfInputTokens: 0.25 }), /Image share of input tokens +25\.0%/);
    assert.match(share({ imageTokens: 0, unmeasuredImages: 0, imageShareOfInputTokens: 0 }), /Image share of input tokens +0\.0%/);
  });

  it("leaves out screenshot and MCP sections when there is nothing to show", () => {
    const text = renderReceipt({ ok: true, totals: {} });
    assert.doesNotMatch(text, /Screenshots|MCP/);
  });

  it("reads the running proxy, sending the key only when asked", async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push([req.url, req.headers.authorization || ""]);
      if (req.headers.authorization !== "Bearer sr_test") res.writeHead(401);
      res.end(JSON.stringify(stats));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = String(server.address().port);
      const result = await run(["receipt"], cleanEnv({ STINGYROUTE_HOME: home, PORT: port, PROXY_API_KEY: "sr_test" }));
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /STINGYROUTE RECEIPT/);
      assert.deepEqual(seen, [["/api/stats", ""], ["/api/stats", "Bearer sr_test"]]);
      const locked = await run(["receipt", "--port", port], cleanEnv({ STINGYROUTE_HOME: home }));
      assert.equal(locked.code, 1);
      assert.match(locked.stderr, /PROXY_API_KEY/);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("says so when the proxy is not running", async () => {
    const result = await run(["receipt", "--port", String(await freePort())], cleanEnv({ STINGYROUTE_HOME: home }));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not running on port \d+/);
    assert.doesNotMatch(result.stderr, /at .*\.js/);
  });

  it("works against a real zero-config proxy", async () => {
    const port = await freePort();
    const env = cleanEnv({ STINGYROUTE_HOME: fs.mkdtempSync(path.join(home, "live-")), OPENAI_API_KEY: "secret-live" });
    const proxy = spawn(process.execPath, [BIN, "start", "--port", String(port)], { env, cwd: env.STINGYROUTE_HOME });
    let log = "";
    proxy.stdout.on("data", (chunk) => { log += chunk; });
    proxy.stderr.on("data", (chunk) => { log += chunk; });
    const closed = new Promise((resolve) => proxy.on("close", resolve));
    try {
      const deadline = Date.now() + 8000;
      while (!/OPENAI_API_KEY/.test(log) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.match(log, /using the keys in your environment: OPENAI_API_KEY/);
      assert.doesNotMatch(log, /secret-live/);
      const result = await run(["receipt", "--port", String(port)], env);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Requests +0/);
    } finally {
      proxy.kill();
      await closed;
    }
  });
});

describe("public docs folder", () => {
  it("serves only public pages, with no em dashes", () => {
    assert.deepEqual(fs.readdirSync(path.join(ROOT, "docs")).sort(), [".nojekyll", "accidents.html", "demo.gif", "docs.html", "index.html", "install.ps1", "install.sh", "install.txt", "llms.txt", "robots.txt", "sitemap.xml"]);
    for (const file of ["README.md", "docs/index.html", "docs/accidents.html", "docs/docs.html", "docs/install.txt", "docs/llms.txt"]) {
      assert.ok(!fs.readFileSync(path.join(ROOT, file), "utf8").includes("\u2014"), file);
    }
  });
});
