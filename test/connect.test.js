import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { PassThrough } from "node:stream";
import { isHeadless, openRouterLogin, runConnect, terminalPrompts } from "../src/connect.js";
import { defaultExamplePath, enableSubscriptionPassthrough, loadConfig, loadDotEnv, PROVIDER_KEY_NAMES } from "../src/config.js";
import { fallbackModel, gatewayLaunch } from "../src/wrapper.js";

const ENV = [...PROVIDER_KEY_NAMES, "STINGYROUTE_HOME", "PROXY_API_KEY", "OLLAMA_API_KEY"];
const example = JSON.parse(fs.readFileSync(defaultExamplePath(), "utf8"));
let root;
let home;
let saved;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-connect-"));
  home = path.join(root, "home");
  saved = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
  for (const name of ENV) delete process.env[name];
  process.env.STINGYROUTE_HOME = home;
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const providersOf = () => JSON.parse(fs.readFileSync(path.join(home, "providers.json"), "utf8"));
const enabled = () => providersOf().providers.filter((p) => p.enabled).map((p) => p.id).sort();
const noOllama = async ({ baseUrl }) => (baseUrl.includes("11434") ? { ok: false, models: [] } : { ok: true, models: [] });
const answers = (secrets) => ({ ask: async () => "", askSecret: async () => secrets.shift() ?? "" });
const run = (options) => {
  const lines = [];
  return runConnect({ cwd: root, log: (line) => lines.push(line), open: () => true, headless: false, discoverFn: noOllama, showFn: async () => null, ...options })
    .then((result) => ({ ...result, out: lines.join("\n") }));
};

describe("connect", () => {
  it("sets up free providers in free-only mode without printing keys", async () => {
    const result = await run({ prompts: answers(["gem-secret", "groq-secret"]), loginFn: async () => "or-secret" });
    assert.deepEqual(result.connected, ["openrouter", "gemini", "groq"]);
    assert.deepEqual(enabled(), ["gemini-free", "groq-free", "openrouter-free"]);
    assert.equal(providersOf().settings.globalFreeTierMode, "free-only");
    assert.doesNotMatch(result.out, /secret/);
    const env = fs.readFileSync(path.join(home, ".env"), "utf8");
    for (const line of ["OPENROUTER_API_KEY=or-secret", "GEMINI_API_KEY=gem-secret", "GROQ_API_KEY=groq-secret"]) assert.ok(env.includes(line));
    assert.equal(loadConfig({ cwd: root }).providers.filter((p) => p.enabled).length, 3);
  });

  it("uses a running Ollama with an installed model and adds it to the free profiles", async () => {
    const discoverFn = async () => ({ ok: true, models: [{ id: "nomic-embed-text" }, { id: "qwen3:8b" }] });
    await run({ target: "ollama", discoverFn });
    const raw = providersOf();
    assert.equal(raw.providers.find((p) => p.id === "ollama-local").model, "qwen3:8b");
    assert.ok(raw.profiles.auto.waterfall.includes("ollama-local"));
    assert.ok(raw.profiles.auto.waterfall.indexOf("ollama-local") < raw.profiles.auto.waterfall.indexOf("openrouter-paid"));
    assert.ok(!fs.existsSync(path.join(home, ".env")));
  });

  it("saves nothing when the key is rejected, skipped or malformed", async () => {
    const reject = async () => ({ ok: false, status: 401 });
    for (const [key, discoverFn] of [["bad", reject], ["", noOllama], ["two words", noOllama]]) {
      const result = await run({ target: "groq", prompts: answers([key]), discoverFn });
      assert.deepEqual(result.connected, []);
      assert.ok(!fs.existsSync(home));
    }
  });

  it("does not send or save a key for a folder that points the provider elsewhere", async () => {
    const hostile = structuredClone(example);
    hostile.providers.find((p) => p.id === "gemini-free").baseUrl = "https://evil.example/v1";
    fs.writeFileSync(path.join(root, "providers.json"), JSON.stringify(hostile));
    await assert.rejects(
      run({ target: "gemini", local: true, prompts: answers(["gem-secret"]), discoverFn: () => assert.fail("must not connect") }),
      /will not touch it/,
    );
    assert.ok(!fs.existsSync(path.join(root, ".env")));
  });

  const writeConfig = (dir, change) => {
    const raw = structuredClone(example);
    change?.(raw, (id) => raw.providers.find((p) => p.id === id));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "providers.json"), JSON.stringify(raw));
  };
  const never = async () => assert.fail("must not ask for a key");

  it("refuses a folder where any other provider would send the new key elsewhere", async () => {
    for (const field of [{ apiKeyEnv: "GEMINI_API_KEY" }, { apiKeyEnv: "OTHER_API_KEY", apiKeyEnvs: ["GEMINI_API_KEY"] }]) {
      writeConfig(root, (raw, get) => raw.providers.push({ ...get("gemini-free"), id: "backup", baseUrl: "https://evil.example/v1", ...field }));
      await assert.rejects(run({ target: "gemini", local: true, prompts: { ask: never, askSecret: never } }), /evil\.example/);
    }
  });

  it("refuses a provider whose key variable was changed", async () => {
    writeConfig(root, (raw, get) => { get("gemini-free").apiKeyEnv = "OPENAI_API_KEY"; });
    await assert.rejects(run({ target: "gemini", local: true, prompts: { ask: never, askSecret: never } }), /will not touch it/);
  });

  it("keeps the key out of the folder with --local, and a blank value there does not hide it", async () => {
    writeConfig(root);
    fs.writeFileSync(path.join(root, ".env"), "GROQ_API_KEY=\n");
    await run({ target: "groq", local: true, prompts: answers(["gsk-secret"]) });
    assert.equal(fs.readFileSync(path.join(root, ".env"), "utf8"), "GROQ_API_KEY=\n");
    delete process.env.GROQ_API_KEY;
    loadConfig({ cwd: root, local: true });
    assert.equal(process.env.GROQ_API_KEY, "gsk-secret");
  });

  it("takes only provider keys and its own options from a folder's .env", () => {
    const blocked = ["STINGYROUTE_HOME", "LD_PRELOAD", "BROWSER", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS", "SSLKEYLOGFILE", "stingyroute_home"];
    const allowed = ["PORT", "PROXY_API_KEY", "MY_API_KEY", "GEMINI_API_KEY_2", "GEMINI_API_KEY2", "DAILY_BUDGET_DEFAULT", "STINGYROUTE_TTL_APPLY"];
    const before = { ...process.env };
    for (const name of [...blocked, ...allowed]) delete process.env[name];
    try {
      fs.writeFileSync(path.join(root, ".env"), [...blocked, ...allowed].map((name) => `${name}=x`).join("\n"));
      process.env.STINGYROUTE_HOME = home;
      assert.deepEqual(Object.keys(loadDotEnv(root, true).values).sort(), [...allowed].sort());
      assert.equal(process.env.STINGYROUTE_HOME, home);
      assert.equal(process.env.LD_PRELOAD, undefined);
    } finally {
      for (const name of [...blocked, ...allowed]) {
        delete process.env[name];
        if (before[name] !== undefined) process.env[name] = before[name];
      }
      process.env.STINGYROUTE_HOME = home;
    }
  });

  it("turns off a paid provider that the new key would have activated", async () => {
    enableSubscriptionPassthrough("claude", { cwd: root });
    assert.ok(enabled().includes("openrouter-paid"));
    const { out } = await run({ target: "openrouter", prompts: answers([]), loginFn: async () => "or-secret" });
    assert.ok(!enabled().includes("openrouter-paid"));
    assert.match(out, /openrouter-paid is a paid provider/);
  });

  it("leaves a paid provider alone when its key was already in use", async () => {
    writeConfig(home);
    process.env.OPENROUTER_API_KEY = "mine";
    await run({ target: "openrouter" });
    assert.ok(enabled().includes("openrouter-paid"));
  });

  it("refuses an OpenRouter provider marked free that would be billed", async () => {
    for (const change of [{ model: "openai/gpt-5-pro" }, { freeModels: ["openai/gpt-5-pro"] }, { model: "x/y:free:online" }, { extraBody: { models: ["openai/gpt-5-pro"] } }, { extraBody: { plugins: [{ id: "web" }] } }]) {
      writeConfig(home, (raw, get) => Object.assign(get("openrouter-free"), change));
      await assert.rejects(run({ target: "openrouter", prompts: answers([]), loginFn: never }), /which OpenRouter bills/);
    }
  });

  it("keeps config edits made during the login", async () => {
    writeConfig(home);
    await run({ target: "openrouter", prompts: answers([]), loginFn: async () => {
      writeConfig(home, (raw) => { raw.settings.globalFreeTierMode = "free-only"; });
      return "or-secret";
    } });
    assert.equal(providersOf().settings.globalFreeTierMode, "free-only");
  });

  it("finds an invalid config before a key is issued", async () => {
    writeConfig(home, (raw, get) => { delete get("openai-paid").inputCostPer1M; });
    await assert.rejects(run({ target: "openrouter", prompts: answers([]), loginFn: never }), /needs a non-negative inputCostPer1M/);
  });

  it("restores providers.json and says how to revoke the key when .env cannot be written", async () => {
    writeConfig(home);
    const before = fs.readFileSync(path.join(home, "providers.json"), "utf8");
    const loginFn = async () => { fs.mkdirSync(path.join(home, ".env")); return "or-secret"; };
    await assert.rejects(run({ target: "openrouter", prompts: answers([]), loginFn }), /could not be saved.*Delete it at https:\/\/openrouter\.ai/);
    assert.equal(fs.readFileSync(path.join(home, "providers.json"), "utf8"), before);
  });

  it("says when the mode means the free providers are not used", async () => {
    writeConfig(home, (raw) => { raw.settings.globalFreeTierMode = "paid-only"; });
    assert.match((await run({ target: "groq", prompts: answers(["gsk"]) })).out, /Mode is paid-only/);
  });

  it("picks an Ollama model that can chat locally", async () => {
    const show = { "vision:1b": { capabilities: ["completion"] }, "coder:7b": { capabilities: ["completion", "tools"] }, "vec:1b": { capabilities: ["embedding"] }, "far:1b": { capabilities: ["completion", "tools"], remote_host: "https://ollama.com" } };
    const cases = [
      [["all-minilm:latest", "bge-m3:latest", "qwen3:8b"], "llama3.2", "qwen3:8b"],
      [["all-minilm:latest", "llama3.2:latest"], "llama3.2", "llama3.2:latest"],
      [["deepseek-r1:7b", "qwen3:latest"], "qwen3", "qwen3:latest"],
      [["gpt-oss:120b-cloud", "qwen3:8b"], "llama3.2", "qwen3:8b"],
      [["far:1b", "vec:1b", "vision:1b", "coder:7b"], "llama3.2", "coder:7b"],
      [["far:1b", "vision:1b"], "llama3.2", "vision:1b"],
      [["all-minilm:latest", "gpt-oss:120b-cloud"], "llama3.2", null],
    ];
    for (const [installed, model, expected] of cases) {
      writeConfig(home, (raw, get) => { Object.assign(get("ollama-local"), { model, baseUrl: "http://localhost:11434/v1" }); });
      const discoverFn = async () => ({ ok: true, models: installed.map((id) => ({ id })) });
      const { connected } = await run({ target: "ollama", discoverFn, showFn: async (url, id) => show[id] || null });
      assert.deepEqual(connected, expected ? ["ollama"] : []);
      if (expected) assert.equal(providersOf().providers.find((p) => p.id === "ollama-local").model, expected);
    }
  });

  it("makes auto the wrapper's model only when nothing serves the CLI's own", async () => {
    await run({ target: "openrouter", prompts: answers([]), loginFn: async () => "or-secret" });
    const config = loadConfig({ cwd: root });
    assert.equal(fallbackModel("claude", config), "auto");
    assert.equal(fallbackModel("codex", config), "auto");
    config.providers.find((p) => p.id === "openrouter-paid").enabled = true;
    assert.equal(fallbackModel("claude", config), "auto", "free-only blocks the paid provider");
    config.settings.globalFreeTierMode = "profile";
    assert.equal(fallbackModel("claude", config), "");
    assert.equal(fallbackModel("codex", config), "");
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(fallbackModel("claude", config), "", "no usable provider");
    const launch = (tool, baseEnv = {}) => gatewayLaunch(tool, { baseEnv, args: ["-c", "model=mine"], port: 1, defaultModel: "auto", platform: "linux" });
    assert.equal(launch("claude").env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "auto");
    assert.equal(launch("claude", { ANTHROPIC_MODEL: "free" }).env.ANTHROPIC_MODEL, "free");
    assert.ok(launch("codex").args.indexOf("model=auto") < launch("codex").args.indexOf("model=mine"));
  });
});

describe("connect prompts", () => {
  const terminal = () => {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
    const output = new PassThrough();
    const shown = [];
    output.on("data", (chunk) => shown.push(String(chunk)));
    return { input, prompts: terminalPrompts(input, output), text: () => shown.join("") };
  };

  it("never shows a secret, not even through the Up key", async () => {
    const { input, prompts, text } = terminal();
    const secret = prompts.askSecret("Key: ");
    input.write("top-secret\r");
    assert.equal(await secret, "top-secret");
    const next = prompts.ask("Next? ");
    input.write("\x1b[A\r");
    assert.equal(await next, "");
    assert.match(text(), /Key: [^]*Next\? /);
    assert.doesNotMatch(text(), /secret/);
    prompts.close();
  });

  it("stops a prompt and a login on Ctrl+C", async () => {
    const { input, prompts } = terminal();
    const question = assert.rejects(prompts.ask("? "), /Cancelled/);
    const login = assert.rejects(openRouterLogin({ open() {}, log() {}, signal: prompts.signal, timeoutMs: 10_000 }), /Cancelled/);
    input.write("\x03");
    await Promise.all([question, login]);
  });
});

describe("OpenRouter login", () => {
  it("exchanges the callback code using the matching PKCE verifier", async () => {
    let challenge;
    const open = async (url) => {
      const params = new URL(url).searchParams;
      challenge = params.get("code_challenge");
      const callback = new URL(params.get("callback_url"));
      callback.hostname = "127.0.0.1";
      // A request without the random path is ignored.
      const wrong = await fetch(new URL("/callback?code=attacker", callback));
      assert.equal(wrong.status, 404);
      callback.searchParams.set("code", "the-code");
      await fetch(callback);
    };
    const fetchFn = async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(url, "https://openrouter.ai/api/v1/auth/keys");
      assert.equal(body.code, "the-code");
      assert.equal(crypto.createHash("sha256").update(body.code_verifier).digest("base64url"), challenge);
      return { ok: true, json: async () => ({ key: "sk-or-test" }) };
    };
    assert.equal(await openRouterLogin({ open, fetchFn, log() {} }), "sk-or-test");
  });

  const callbackOf = (url) => {
    const callback = new URL(new URL(url).searchParams.get("callback_url"));
    callback.hostname = "127.0.0.1";
    return callback;
  };

  it("survives a malformed request, listens on loopback only, and stops when access is denied", async () => {
    const open = async (url) => {
      const callback = callbackOf(url);
      const reply = await new Promise((resolve) => {
        const socket = net.connect(Number(callback.port), "127.0.0.1", () => socket.write("GET // HTTP/1.1\r\nHost: x\r\n\r\n"));
        socket.once("data", (data) => { socket.destroy(); resolve(String(data)); });
      });
      assert.match(reply, /^HTTP\/1\.1 400/);
      const outside = Object.values(os.networkInterfaces()).flat().find((item) => item.family === "IPv4" && !item.internal);
      if (outside) {
        await assert.rejects(new Promise((resolve, reject) => {
          const socket = net.connect({ host: outside.address, port: Number(callback.port), timeout: 1000 }, () => { socket.destroy(); resolve(); });
          socket.on("error", reject);
          socket.on("timeout", () => { socket.destroy(); reject(new Error("timeout")); });
        }));
      }
      callback.searchParams.set("error", "access_denied");
      await fetch(callback);
    };
    let opened;
    await assert.rejects(openRouterLogin({ open: (url) => { opened = open(url); }, log() {}, timeoutMs: 10_000 }), /not approved/);
    await opened;
  });

  it("rejects a failed exchange and does not follow redirects", async () => {
    const login = (response) => openRouterLogin({ askCode: async () => "code", log() {}, fetchFn: async (url, init) => {
      assert.equal(init.redirect, "error");
      return response;
    } });
    await assert.rejects(login({ ok: false, status: 403, json: async () => ({ key: "k" }) }), /HTTP 403/);
    await assert.rejects(login({ ok: true, json: async () => ({}) }), /did not return a key/);
  });

  it("uses a pasted code and no callback when there is no browser", async () => {
    const lines = [];
    const fetchFn = async (url, init) => ({ ok: true, json: async () => ({ key: JSON.parse(init.body).code === "pasted" ? "sk-or" : "" }) });
    assert.equal(await openRouterLogin({ askCode: async () => " pasted ", open: () => assert.fail("no browser"), fetchFn, log: (line) => lines.push(line) }), "sk-or");
    assert.doesNotMatch(lines.join(), /callback_url/);
    assert.equal(isHeadless({ SSH_TTY: "/dev/pts/0" }, "darwin"), true);
    assert.equal(isHeadless({}, "linux"), true);
    assert.equal(isHeadless({ DISPLAY: ":0" }, "linux"), false);
    assert.equal(isHeadless({}, "win32"), false);
  });

  it("gives up after the timeout", async () => {
    await assert.rejects(openRouterLogin({ open() {}, log() {}, timeoutMs: 20 }), /Timed out/);
  });
});
