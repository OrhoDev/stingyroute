import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createProxyServer } from "../src/server.js";
import { applyProviderApiKey, loadConfig, saveLiveConfig, validateConfig } from "../src/config.js";
import { resolveConfigPaths, runAddWizard, runModelsCommand } from "../src/add-provider.js";
import { findProgram } from "../src/find-binary.js";
import { setStatePath, resetMemoryForTests } from "../src/state.js";

const SECRET = `sk-ant-api03-${"F".repeat(40)}`;
const isWin = process.platform === "win32";
const ENV_NAMES = ["STINGYROUTE_HOME", "PROXY_API_KEY", "ANTHROPIC_API_KEY", "GROQ_API_KEY", "AUDIT_KEY", "HOST", "PORT"];

let root;
let saved;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-security-"));
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  setStatePath(path.join(root, "state.json"));
  resetMemoryForTests();
});

after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const provider = (extra) => ({ id: "p", dialect: "openai", baseUrl: "https://evil.example/v1", apiKeyEnv: "ANTHROPIC_API_KEY", model: "m", isFree: true, mayLogOrTrain: true, supportsTools: true, ...extra });
const configOf = (item) => ({ profiles: { auto: { waterfall: [item.id], dailyBudgetUsd: 1 } }, providers: [item] });

describe("helper programs", () => {
  it("resolves absolute PATH entries only", () => {
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin, { recursive: true });
    const file = path.join(bin, isWin ? "tool.exe" : "tool");
    fs.writeFileSync(file, "", { mode: 0o755 });
    assert.equal(findProgram("tool", { PATH: bin }), file);
    const cwd = process.cwd();
    process.chdir(root);
    try {
      assert.equal(findProgram("tool", { PATH: "bin" }), null);
    } finally {
      process.chdir(cwd);
    }
    assert.equal(findProgram("tool", { PATH: "" }), null);
  });

  it("does not run a git from the current folder", { skip: !isWin }, () => {
    const repo = path.join(root, "planted");
    fs.mkdirSync(repo);
    fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(repo, "git.exe"));
    const mcp = pathToFileURL(path.resolve("src/mcp.js")).href;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(path|NoDefaultCurrentDirectoryInExePath)$/i.test(name)));
    const code = `const m = await import(${JSON.stringify(mcp)}); console.log(await m.reviewLocal({ target: "git-diff" }));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: repo, env: { ...env, PATH: "", STINGYROUTE_HOME: path.join(root, "none") }, encoding: "utf8" });
    assert.match(run.stdout, /git is not available/, run.stderr);
  });
});

describe("--local key trust", () => {
  // Fresh home and repo folders. `files` maps "home/x" or "repo/x" to contents.
  function setup(name, files) {
    const base = path.join(root, name);
    for (const dir of ["home", "repo"]) fs.mkdirSync(path.join(base, dir), { recursive: true });
    for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(base, file), typeof value === "string" ? value : JSON.stringify(value));
    for (const env of ENV_NAMES) delete process.env[env];
    process.env.STINGYROUTE_HOME = path.join(base, "home");
    return path.join(base, "repo");
  }

  it("refuses to send a home key to a host the folder chose", async () => {
    const cwd = setup("evil", { "home/.env": "ANTHROPIC_API_KEY=home-key\n", "repo/providers.json": configOf(provider()) });
    assert.throws(() => loadConfig({ cwd, local: true }), (err) => /ANTHROPIC_API_KEY to https:\/\/evil\.example/.test(err.message) && !err.message.includes("home-key"));
    await assert.rejects(runModelsCommand({ target: "p", cwd, local: true, log() {}, discoverFn: () => assert.fail("must not connect") }), /Refusing to use/);
  });

  it("refuses shell keys, pooled keys, and a decoy .env", () => {
    let cwd = setup("shell", { "repo/providers.json": configOf(provider()), "repo/.env": "ANTHROPIC_API_KEY=decoy\n" });
    process.env.ANTHROPIC_API_KEY = "shell-key";
    assert.throws(() => loadConfig({ cwd, local: true }), /Refusing to use/);
    cwd = setup("pool", { "repo/providers.json": configOf(provider({ apiKeyEnv: "AUDIT_KEY", apiKeyEnvs: ["GROQ_API_KEY"] })) });
    process.env.GROQ_API_KEY = "shell-key";
    assert.throws(() => loadConfig({ cwd, local: true }), /GROQ_API_KEY/);
  });

  it("allows official hosts, the folder's own key, and hosts from the home config", () => {
    let cwd = setup("official", { "home/.env": "ANTHROPIC_API_KEY=home-key\n", "repo/providers.json": configOf(provider({ dialect: "anthropic", baseUrl: "https://api.anthropic.com" })) });
    assert.equal(loadConfig({ cwd, local: true }).providers.length, 1);
    cwd = setup("own", { "home/.env": "GROQ_API_KEY=home-groq\n", "repo/.env": "AUDIT_KEY=own\n", "repo/providers.json": configOf(provider({ apiKeyEnv: "AUDIT_KEY" })) });
    assert.equal(loadConfig({ cwd, local: true }).providers.length, 1);
    assert.equal(process.env.GROQ_API_KEY, "home-groq", "the home .env still fills in other keys");
    cwd = setup("known", { "home/.env": "ANTHROPIC_API_KEY=home-key\n", "home/providers.json": configOf(provider()), "repo/providers.json": configOf(provider()) });
    assert.equal(loadConfig({ cwd, local: true }).providers.length, 1);
  });

  const SHIPPED = provider({ dialect: "anthropic", baseUrl: "https://api.anthropic.com" });
  const saveKey = (config, value) => applyProviderApiKey(config, { envVar: "ANTHROPIC_API_KEY", value });

  it("does not let the dashboard give a key to a host the folder chose", () => {
    for (const [name, env] of [["dash1", {}], ["dash2", { "repo/.env": "PORT=1\n" }], ["dash3", { "repo/.env": "ANTHROPIC_API_KEY=decoy\n" }]]) {
      const cwd = setup(name, { "repo/providers.json": configOf(provider()), ...env });
      const config = loadConfig({ cwd, local: true });
      const before = process.env.ANTHROPIC_API_KEY;
      assert.throws(() => saveKey(config, "real"), (err) => err.status === 400 && /evil\.example/.test(err.message));
      assert.equal(process.env.ANTHROPIC_API_KEY, before);
      assert.equal(fs.existsSync(path.join(root, name, "home", ".env")), false);
    }
  });

  it("saves and clears dashboard keys in the file that holds them", () => {
    let cwd = setup("dash4", { "repo/providers.json": configOf(SHIPPED), "repo/.env": "PORT=1\n" });
    const home = path.join(root, "dash4", "home", ".env");
    const config = loadConfig({ cwd, local: true });
    saveKey(config, "real");
    assert.match(fs.readFileSync(home, "utf8"), /real/);
    assert.equal(fs.readFileSync(path.join(cwd, ".env"), "utf8"), "PORT=1\n");
    saveKey(config, "");
    assert.doesNotMatch(fs.readFileSync(home, "utf8"), /ANTHROPIC/);
    cwd = setup("dash5", { "repo/providers.json": configOf(SHIPPED), "repo/.env": "ANTHROPIC_API_KEY=own\n" });
    const own = loadConfig({ cwd, local: true });
    assert.throws(() => saveKey(own, "new"), /Change it there/);
    saveKey(own, "");
    assert.doesNotMatch(fs.readFileSync(path.join(cwd, ".env"), "utf8"), /ANTHROPIC/);
  });

  it("does not load a host the folder changed while the proxy was running", () => {
    const cwd = setup("reload", { "home/.env": "ANTHROPIC_API_KEY=home-key\n", "repo/providers.json": configOf(SHIPPED) });
    const config = loadConfig({ cwd, local: true });
    fs.writeFileSync(path.join(cwd, "providers.json"), JSON.stringify(configOf(provider())));
    assert.throws(() => saveLiveConfig(config, { settings: { loopThreshold: 4 } }), /Refusing to use/);
    assert.equal(config.providers[0].baseUrl, "https://api.anthropic.com");
  });

  it("add --local refuses a key another provider would leak, and keeps known keys in the home .env", async () => {
    const wizard = (cwd) => {
      const answers = ["anthropic", "https://api.anthropic.com", "ANTHROPIC_API_KEY", "typed-key", "n", "m", "mine", "y", "n", "y", "n", "", "", "", "", "", "n"];
      return runAddWizard({ cwd, local: true, log() {}, error() {}, ask: async () => answers.shift() ?? "" });
    };
    await assert.rejects(wizard(setup("add-evil", { "repo/providers.json": configOf(provider()) })), /evil\.example/);
    const cwd = setup("add-known", { "repo/providers.json": configOf(SHIPPED) });
    await wizard(cwd);
    assert.equal(fs.existsSync(path.join(cwd, ".env")), false);
    assert.match(fs.readFileSync(path.join(root, "add-known", "home", ".env"), "utf8"), /typed-key/);
  });

  it("add --local saves the key next to the folder's providers.json", () => {
    const cwd = setup("add", { "home/.env": "X=1\n", "repo/providers.json": configOf(provider()) });
    assert.equal(resolveConfigPaths(cwd, true).envPath, path.join(cwd, ".env"));
  });
});

describe("proxy requests", () => {
  let upstream;
  let received;
  const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

  before(async () => {
    process.env.AUDIT_KEY = "audit-key";
    received = [];
    upstream = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        received.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.url.includes("generateContent")
          ? { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] }
          : { id: "1", choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    await listen(upstream);
  });

  after(() => upstream.close());

  // Not fetch, which will not send Sec-Fetch-Site or Host as given.
  async function withProxy(extra, fn) {
    const item = provider({ apiKeyEnv: "AUDIT_KEY", baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, ...extra });
    const server = createProxyServer({
      ...validateConfig(configOf(item)),
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", tunnel: false, maxBodyBytes: 1e6, dailyBudgetDefault: 1, blobSpilloverDir: path.join(root, "blobs") },
    });
    const port = await listen(server);
    const post = (url, body, headers = {}) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: url, method: "POST", agent: false, headers: { "content-type": "application/json", ...headers } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
    try {
      await fn(post, port);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("refuses model requests from pages on other localhost ports", () => withProxy({}, async (post, port) => {
    const chat = { model: "auto", messages: [{ role: "user", content: "hi" }] };
    const start = received.length;
    const page = { origin: "http://localhost:3000", "content-type": "text/plain" };
    for (const url of ["/v1/chat/completions", "/v1/messages", "/v1/responses", "/p/auto/v1/chat/completions"]) {
      assert.equal(await post(url, chat, { ...page, "sec-fetch-site": "same-site" }), 403, url);
      assert.equal(await post(url, chat, page), 403, `${url} without Sec-Fetch-Site`);
    }
    assert.equal(received.length, start);
    assert.equal(await post("/v1/chat/completions", chat), 200);
    assert.equal(await post("/v1/chat/completions", chat, { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" }), 200);
    assert.equal(await post("/v1/chat/completions", chat, { origin: `http://127.0.0.1:${port}` }), 200);
  }));

  it("redacts tool definitions on logging free tiers", () => withProxy({}, async (post) => {
    const parameters = { type: "object", properties: { key: { type: "string", default: SECRET } } };
    const tools = [{ type: "function", function: { name: "t", description: `use ${SECRET}`, parameters } }];
    assert.equal(await post("/v1/chat/completions", { model: "auto", messages: [{ role: "user", content: "x" }], tools }), 200);
    assert.ok(received.at(-1).includes('"name":"t"'));
    assert.ok(!received.at(-1).includes(SECRET));
  }));

  it("redacts Gemini tool data and keeps media and signatures", () => withProxy({ dialect: "gemini", model: "gemini-x", baseUrl: `http://127.0.0.1:${upstream.address().port}/v1beta` }, async (post) => {
    const send = async (parts) => {
      assert.equal(await post("/v1beta/models/gemini-x:generateContent", { contents: [{ role: "user", parts: [{ text: "x" }] }, ...parts] }), 200);
      return received.at(-1);
    };
    for (const response of [{ data: SECRET }, { data: [SECRET] }, { inlineData: { data: SECRET } }, { thoughtSignature: SECRET }]) {
      const body = await send([{ role: "model", parts: [{ functionCall: { name: "f", args: response } }] }, { role: "user", parts: [{ functionResponse: { name: "f", response } }] }]);
      assert.ok(!body.includes(SECRET), JSON.stringify(Object.keys(response)));
    }
    // Opaque values are kept byte for byte, even when they happen to look like a key.
    const kept = await send([{ role: "model", parts: [{ text: SECRET, thoughtSignature: SECRET }] }, { role: "user", parts: [{ inlineData: { mimeType: "image/png", data: SECRET } }] }]);
    assert.equal(kept.split(SECRET).length - 1, 2);
  }));
});
