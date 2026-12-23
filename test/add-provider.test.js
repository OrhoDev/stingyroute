import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyProviderToConfig,
  discoverModels,
  filterModels,
  parseModelsPayload,
  runAddWizard,
  runModelsCommand,
  saveProviderFiles,
} from "../src/add-provider.js";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function startMock(handler) {
  const server = http.createServer(handler);
  return listen(server).then((port) => ({ server, port }));
}

function sampleConfig() {
  return {
    settings: { requestTimeoutMs: 5000 },
    profiles: {
      auto: { waterfall: ["keep-free", "keep-paid"], dailyBudgetUsd: 0.5 },
      coding: { waterfall: ["keep-paid"], dailyBudgetUsd: 1 },
    },
    providers: [
      {
        id: "keep-free",
        dialect: "openai",
        baseUrl: "https://example.test/v1",
        apiKeyEnv: "KEEP_API_KEY",
        model: "keep-model",
        isFree: true,
      },
      {
        id: "keep-paid",
        dialect: "openai",
        baseUrl: "https://paid.example.test/v1",
        apiKeyEnv: "PAID_API_KEY",
        model: "paid-model",
        isFree: false,
      },
    ],
  };
}

describe("add-provider", () => {
  let home;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-add-"));
  });

  after(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("parses OpenAI /models payloads and filters by substring", async () => {
    const mock = await startMock((req, res) => {
      assert.equal(req.method, "GET");
      assert.equal(req.url, "/v1/models");
      assert.equal(req.headers.authorization, "Bearer test-openai-key");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "llama-3.3-70b", owned_by: "cerebras", context_length: 128000 },
            { id: "qwen-3-32b", owned_by: "cerebras" },
            { id: "gpt-oss-120b", owned_by: "openai" },
          ],
        }),
      );
    });
    try {
      const discovered = await discoverModels({
        baseUrl: `http://127.0.0.1:${mock.port}/v1`,
        dialect: "openai",
        apiKey: "test-openai-key",
      });
      assert.equal(discovered.ok, true);
      assert.deepEqual(
        discovered.models.map((m) => m.id),
        ["gpt-oss-120b", "llama-3.3-70b", "qwen-3-32b"],
      );
      const filtered = filterModels(discovered.models, "QWEN");
      assert.deepEqual(
        filtered.map((m) => m.id),
        ["qwen-3-32b"],
      );
      const parsed = parseModelsPayload({ models: [{ id: "alt-shape" }] }, "openai");
      assert.equal(parsed[0].id, "alt-shape");
    } finally {
      await close(mock.server);
    }
  });

  it("filters Gemini models to generateContent and strips the models/ prefix", async () => {
    const mock = await startMock((req, res) => {
      assert.equal(req.url, "/v1beta/models");
      assert.equal(req.headers["x-goog-api-key"], "test-gemini-key");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-flash",
              supportedGenerationMethods: ["generateContent", "countTokens"],
              inputTokenLimit: 1048576,
            },
            {
              name: "models/embedding-001",
              supportedGenerationMethods: ["embedContent"],
            },
            {
              name: "models/gemini-2.5-pro",
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
      );
    });
    try {
      const discovered = await discoverModels({
        baseUrl: `http://127.0.0.1:${mock.port}/v1beta`,
        dialect: "gemini",
        apiKey: "test-gemini-key",
      });
      assert.equal(discovered.ok, true);
      assert.deepEqual(
        discovered.models.map((m) => m.id),
        ["gemini-2.5-flash", "gemini-2.5-pro"],
      );
      assert.equal(discovered.models[0].contextLength, 1048576);
    } finally {
      await close(mock.server);
    }
  });

  it("inserts a provider into providers.json and .env atomically without dropping existing entries", () => {
    const dir = fs.mkdtempSync(path.join(home, "save-"));
    const providersPath = path.join(dir, "providers.json");
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(providersPath, `${JSON.stringify(sampleConfig(), null, 2)}\n`);
    fs.writeFileSync(envPath, "KEEP_API_KEY=keep-secret\nPAID_API_KEY=paid-secret\n");

    const secret = "sk-live-should-never-land-in-providers";
    saveProviderFiles({
      providersPath,
      envPath,
      provider: {
        id: "cerebras-fast",
        dialect: "openai",
        baseUrl: "https://api.cerebras.ai/v1",
        apiKeyEnv: "CEREBRAS_API_KEY",
        model: "llama-3.3-70b",
        isFree: true,
        mayLogOrTrain: false,
        supportsTools: true,
        supportsVision: false,
        inputCostPer1M: 0,
        cachedInputCostPer1M: 0,
        outputCostPer1M: 0,
      },
      apiKey: secret,
      apiKeyEnv: "CEREBRAS_API_KEY",
      profileNames: ["auto"],
      position: "before-paid",
      overwrite: false,
    });

    const saved = JSON.parse(fs.readFileSync(providersPath, "utf8"));
    assert.equal(saved.providers.length, 3);
    assert.equal(saved.providers[0].id, "keep-free");
    assert.equal(saved.providers[1].id, "keep-paid");
    assert.equal(saved.providers[2].id, "cerebras-fast");
    assert.equal(saved.providers[2].apiKeyEnv, "CEREBRAS_API_KEY");
    assert.equal(saved.providers[2].apiKey, undefined);
    assert.deepEqual(saved.profiles.auto.waterfall, ["keep-free", "cerebras-fast", "keep-paid"]);
    assert.deepEqual(saved.profiles.coding.waterfall, ["keep-paid"]);
    assert.equal(saved.settings.requestTimeoutMs, 5000);

    const providersText = fs.readFileSync(providersPath, "utf8");
    const envText = fs.readFileSync(envPath, "utf8");
    assert.equal(providersText.includes(secret), false);
    assert.match(envText, /^KEEP_API_KEY=keep-secret$/m);
    assert.match(envText, /^PAID_API_KEY=paid-secret$/m);
    assert.match(envText, /^CEREBRAS_API_KEY=sk-live-should-never-land-in-providers$/m);
  });

  it("never writes the API key into providers.json even if a caller tries to attach one", () => {
    const raw = sampleConfig();
    applyProviderToConfig(
      raw,
      {
        id: "sneaky",
        dialect: "openai",
        baseUrl: "https://example.test/v1",
        apiKeyEnv: "SNEAKY_API_KEY",
        apiKey: "should-be-stripped",
        model: "x",
        isFree: true,
      },
      { profileNames: [], position: "end" },
    );
    const added = raw.providers.find((item) => item.id === "sneaky");
    assert.equal(added.apiKey, undefined);
    assert.equal(JSON.stringify(raw).includes("should-be-stripped"), false);
  });

  it("falls back to a manual model id when /models returns 404", async () => {
    const mock = await startMock((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "chatcmpl-test", choices: [{ message: { role: "assistant", content: "ok" } }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = fs.mkdtempSync(path.join(home, "wizard-"));
    const providersPath = path.join(dir, "providers.json");
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(providersPath, `${JSON.stringify(sampleConfig(), null, 2)}\n`);
    fs.writeFileSync(envPath, "KEEP_API_KEY=keep-secret\n");

    const answers = [
      "openai",
      `http://127.0.0.1:${mock.port}/v1`,
      "MANUAL_API_KEY",
      "manual-secret-key",
      "y",
      "manual-fallback-model",
      "manual-host",
      "y",
      "n",
      "y",
      "n",
      "",
      "",
      "",
      "",
      "auto",
      "end",
      "n",
    ];
    const logs = [];
    try {
      await runAddWizard({
        providersPath,
        envPath,
        ask: async () => {
          if (!answers.length) throw new Error("wizard asked too many questions");
          return answers.shift();
        },
        log: (line) => logs.push(String(line)),
        error: (line) => logs.push(String(line)),
        pingFn: async () => ({ ok: true, ms: 1, detail: "HTTP 200" }),
      });
      assert.equal(answers.length, 0);
      assert.match(logs.join("\n"), /Could not list models/);
      const saved = JSON.parse(fs.readFileSync(providersPath, "utf8"));
      const added = saved.providers.find((item) => item.id === "manual-host");
      assert.ok(added);
      assert.equal(added.model, "manual-fallback-model");
      assert.equal(added.apiKeyEnv, "MANUAL_API_KEY");
      assert.equal(fs.readFileSync(providersPath, "utf8").includes("manual-secret-key"), false);
      assert.match(fs.readFileSync(envPath, "utf8"), /^MANUAL_API_KEY=manual-secret-key$/m);
      assert.equal(saved.providers.some((item) => item.id === "keep-free"), true);
    } finally {
      await close(mock.server);
    }
  });

  it("prints a models table for a configured provider and honors --search", async () => {
    const mock = await startMock((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "alpha-one", owned_by: "lab" }, { id: "beta-two", owned_by: "lab" }] }));
    });
    const dir = fs.mkdtempSync(path.join(home, "models-"));
    const providersPath = path.join(dir, "providers.json");
    const envPath = path.join(dir, ".env");
    const config = sampleConfig();
    config.providers.push({
      id: "lab-local",
      dialect: "openai",
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      apiKeyEnv: "LAB_API_KEY",
      model: "alpha-one",
      isFree: true,
    });
    fs.writeFileSync(providersPath, `${JSON.stringify(config, null, 2)}\n`);
    fs.writeFileSync(envPath, "LAB_API_KEY=lab-secret\n");
    const lines = [];
    try {
      const models = await runModelsCommand({
        target: "lab-local",
        search: "beta",
        cwd: dir,
        local: true,
        log: (line) => lines.push(String(line)),
      });
      assert.deepEqual(
        models.map((m) => m.id),
        ["beta-two"],
      );
      assert.match(lines.join("\n"), /beta-two/);
      assert.equal(lines.join("\n").includes("alpha-one"), false);
      assert.equal(lines.join("\n").includes("lab-secret"), false);
    } finally {
      await close(mock.server);
    }
  });
});
