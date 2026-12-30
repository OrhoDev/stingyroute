import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { handleHookEvent, printHookConfig } from "../src/hook.js";
import { redactSecrets, optimizeRequest, optimizeText, detectClipKind } from "../src/optimizer.js";
import { slimClipText, clipboardReadCommand, clipboardWriteCommand, readClipboard, writeClipboard } from "../src/clip.js";
import { applySchemaDiet, buildPrefixAnatomy, globMatch, packJsonTables } from "../src/prefix-diet.js";
import { createProxyServer, listenProxy, hostIsLocal } from "../src/server.js";
import { setStatePath, resetMemoryForTests, loadState, recordCompletion, reconcileRecentCost } from "../src/state.js";
import { delegateCheap, fetchClean, readImageCached, isPrivateAddress, setLookupForTests } from "../src/mcp.js";
import { selectCandidates } from "../src/router.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "stingyroute.js");
const SAFE = ["src/task-management-dashboard.ts", "risk-assessment-check", "disk-usage-report"];

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}
function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

describe("noship regressions", () => {
  let home;
  let config;

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-noship-"));
    process.env.STINGYROUTE_HOME = home;
    setStatePath(path.join(home, "state.json"));
    resetMemoryForTests();
    config = {
      settings: { singleToolMaxChars: 12000, loopThreshold: 3, loopAllowlist: ["wait"] },
      runtime: { blobSpilloverDir: path.join(home, "blobs"), port: 8787 },
    };
  });

  after(() => {
    setLookupForTests(null);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("C2 leaves ordinary identifiers untouched", () => {
    for (const sample of SAFE) {
      assert.equal(redactSecrets(sample), sample);
      assert.equal(slimClipText(sample, { kind: "file" }).text, sample);
      const hook = handleHookEvent({
        target: "claude",
        event: "post-tool",
        payload: { tool_name: "Grep", tool_response: sample },
        config,
        persistMetrics: false,
      });
      assert.deepEqual(hook.stdout, {});
    }
    assert.match(redactSecrets("token sk-abcdefghijklmnopqrstuvwxyz"), /\[REDACTED_SECRET\]/);
  });

  it("C1 and M5 do not deny distinct Antigravity or Copilot calls and store only hashes", () => {
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    for (const [name, args] of [["read_file", { Path: "a.js" }], ["run_command", { CommandLine: "npm test" }], ["edit_file", { Path: "b.js" }]]) {
      const result = handleHookEvent({
        target: "antigravity",
        event: "pre-tool",
        payload: { toolCall: { name, args } },
        config,
        persistMetrics: false,
      });
      assert.deepEqual(result.stdout, {});
    }
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    for (const command of ["ls", "git status", "npm test"]) {
      const result = handleHookEvent({
        target: "copilot",
        event: "pre-tool",
        payload: { toolName: "bash", toolArgs: JSON.stringify({ command }) },
        config,
        persistMetrics: false,
      });
      assert.deepEqual(result.stdout, {});
    }
    const open = handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { note: "no tool identity" },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(open.stdout, {});
    fs.rmSync(path.join(home, "hook-loops.json"), { force: true });
    handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { tool_name: "Bash", tool_input: { command: "echo hunter2-plain-secret" } },
      config,
      persistMetrics: false,
    });
    handleHookEvent({
      target: "claude",
      event: "pre-tool",
      payload: { tool_name: "Write", tool_input: { content: "y".repeat(2_000_000) } },
      config,
      persistMetrics: false,
    });
    const stored = fs.readFileSync(path.join(home, "hook-loops.json"), "utf8");
    assert.equal(stored.includes("hunter2-plain-secret"), false);
    assert.equal(stored.length < 2000, true);
    assert.match(stored, /[0-9a-f]{64}/);
  });

  it("H7 prints vendor hook config shapes", () => {
    const copilot = JSON.parse(printHookConfig("copilot").split("\n").slice(2).join("\n"));
    assert.equal(copilot.version, 1);
    assert.equal(typeof copilot.hooks.preToolUse[0].bash, "string");
    assert.equal(typeof copilot.hooks.preToolUse[0].powershell, "string");
    const codex = JSON.parse(printHookConfig("codex").split("\n").slice(2).join("\n"));
    assert.equal(Array.isArray(codex.hooks.PreToolUse[0].hooks), true);
    const antigravity = JSON.parse(printHookConfig("antigravity").split("\n").slice(2).join("\n"));
    assert.equal(Array.isArray(antigravity["stingyroute-loop"].PreToolUse[0].hooks), true);
    assert.match(printHookConfig("claude"), /Bash\|PowerShell/);
    assert.match(printHookConfig("claude"), /node/);
  });

  it("H1 round-trips Windows clipboard UTF-8 without an extra newline", () => {
    if (process.platform !== "win32") return;
    assert.match(clipboardReadCommand().args.join(" "), /UTF8/);
    assert.match(clipboardWriteCommand().args.join(" "), /UTF8/);
    const sample = "é — čćž";
    const previous = readClipboard();
    try {
      writeClipboard(sample);
      assert.equal(readClipboard(), sample);
    } finally {
      writeClipboard(previous);
    }
  });

  it("H2 and M4 leave JSX and template URLs untouched in auto and light modes", () => {
    const jsx = 'export function Card() {\n  return <div className="x" data-id="1">https://example.com/${id}</div>;\n}\n';
    assert.equal(detectClipKind(jsx), "file");
    assert.equal(slimClipText(jsx, { kind: "auto", redact: false }).text, jsx);
    const light = optimizeRequest(
      {
        messages: [
          { role: "assistant", tool_calls: [{ id: "w", type: "function", function: { name: "browser_snapshot", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "w", content: '<div class="x" data-testid="buy">see https://example.com/${sku}</div>' },
        ],
      },
      { isFree: false, mayLogOrTrain: false },
      {},
      { compression: "light" },
      { writeBlobs: false },
    );
    assert.match(light.body.messages[1].content, /class="x"/);
    assert.match(light.body.messages[1].content, /\$\{sku\}/);
  });

  it("H5 does not table-pack Bash JSON or unsafe JSON", () => {
    const raw = '{"id":12345678901234567890,"rows":[{"name":"a","v":1},{"name":"b","v":2},{"name":"c","v":3},{"name":"d","v":4},{"name":"e","v":5},{"name":"f","v":6}]}';
    const hook = handleHookEvent({
      target: "claude",
      event: "post-tool",
      payload: { tool_name: "Bash", tool_response: { stdout: raw, stderr: "" } },
      config,
      persistMetrics: false,
    });
    assert.deepEqual(hook.stdout, {});
    assert.equal(packJsonTables(raw).text, raw);
    const proto = '{"__proto__":{"a":1},"rows":[{"n":"a"},{"n":"b"},{"n":"c"},{"n":"d"},{"n":"e"},{"n":"f"}]}';
    assert.equal(packJsonTables(proto).text.includes("_table"), false);
    const safe = optimizeText(JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ id: i, name: `item-${i}` }))), { contentKind: "json", redact: false });
    assert.match(safe.text, /_table/);
    assert.equal(optimizeText(raw, { contentKind: "json", redact: false }).text.includes("12345678901234567890"), true);
    for (const compression of ["light", "aggressive"]) {
      const web = optimizeRequest(
        {
          messages: [
            { role: "assistant", tool_calls: [{ id: "w", type: "function", function: { name: "browser_fetch", arguments: "{}" } }] },
            { role: "tool", tool_call_id: "w", content: raw },
          ],
        },
        { isFree: compression === "aggressive" },
        {},
        { compression },
        { writeBlobs: false },
      );
      assert.equal(web.body.messages[1].content.includes("12345678901234567890"), true);
      assert.equal(web.body.messages[1].content.includes("12345678901234567000"), false);
    }
  });

  it("H3 keeps excludeTools on retry and records both dynamic-prune calls", async () => {
    const bodies = [];
    const upstream = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw || "{}");
        bodies.push((body.tools || []).map((tool) => tool.function?.name));
        const names = bodies[bodies.length - 1];
        res.writeHead(200, { "content-type": "application/json" });
        if (names.includes("delete_everything") || names.includes("tool_1")) {
          res.end(JSON.stringify({
            id: "gen-retry",
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.02 },
          }));
          return;
        }
        res.end(JSON.stringify({
          id: "gen-first",
          choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "1", type: "function", function: { name: names.includes("read") ? "delete_everything" : "tool_1", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.01 },
        }));
      });
    });
    const upPort = await listen(upstream);
    process.env.NOSHIP_KEY = "fake";
    const proxy = createProxyServer({
      settings: { loopThreshold: 99, requestTimeoutMs: 5000, historyTruncation: "off", redactSecretsOnFreeTiers: false },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, excludeTools: ["delete_*"], waterfall: ["paid"] } },
      providers: [{ id: "paid", dialect: "openai", baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeyEnv: "NOSHIP_KEY", model: "m", isFree: false, supportsTools: true, supportsVision: true, enabled: true, inputCostPer1M: 1, outputCostPer1M: 1 }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", dailyBudgetDefault: 1, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1e7 },
    });
    const port = await listen(proxy);
    const excluded = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "hi" }],
        tools: ["read", "delete_everything"].map((name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } })),
      }),
    });
    assert.equal(excluded.status, 200);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].includes("delete_everything"), false);
    await close(proxy);

    bodies.length = 0;
    resetMemoryForTests();
    const tools = Array.from({ length: 10 }, (_, i) => ({ type: "function", function: { name: `tool_${i}`, description: `does thing ${i}`, parameters: { type: "object", properties: {} } } }));
    const pruneProxy = createProxyServer({
      settings: { loopThreshold: 99, requestTimeoutMs: 5000, historyTruncation: "off", redactSecretsOnFreeTiers: false },
      profiles: { auto: { compression: "off", outputStyle: "off", dailyBudgetUsd: 1, dynamicToolPruning: "free-only", waterfall: ["free"] } },
      providers: [{ id: "free", dialect: "openai", baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeyEnv: "NOSHIP_KEY", model: "m", isFree: true, supportsTools: true, supportsVision: true, enabled: true, inputCostPer1M: 0, outputCostPer1M: 0 }],
      runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", dailyBudgetDefault: 1, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1e7 },
    });
    const prunePort = await listen(pruneProxy);
    const pruned = await fetch(`http://127.0.0.1:${prunePort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "please use tool_0 now" }], tools }),
    });
    assert.equal(pruned.status, 200);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].includes("tool_1"), false);
    assert.equal(bodies[1].includes("tool_1"), true);
    const health = await (await fetch(`http://127.0.0.1:${prunePort}/health`)).json();
    assert.equal(health.totals.requests, 2);
    await close(pruneProxy);
    await close(upstream);
  });

  it("H6 keeps string false free-only, treats missing isFree as paid, and prints paid cost", async () => {
    let freeOnly = "";
    const server = http.createServer((req, res) => {
      freeOnly = String(req.headers["x-stingy-free-only"] || "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "mock", stingyroute: { provider: "paid", costUsd: 0.0123 }, choices: [{ message: { role: "assistant", content: "done" } }] }));
    });
    const port = await listen(server);
    const cfg = { settings: {}, profiles: { auto: { waterfall: ["paid"], dailyBudgetUsd: 1 } }, runtime: { port, proxyApiKey: "", blobSpilloverDir: path.join(home, "blobs") } };
    await delegateCheap({ task: "t", input: "i", allowPaid: "false" }, cfg);
    assert.equal(freeOnly, "1");
    const paid = await delegateCheap({ task: "t", input: "i", allowPaid: true }, cfg);
    assert.equal(freeOnly, "");
    assert.match(paid, /\$0\.0123/);
    await close(server);

    process.env.NOSHIP_KEY = "fake";
    const picked = selectCandidates(
      {
        settings: {},
        profiles: { auto: { waterfall: ["mystery"], dailyBudgetUsd: 1 } },
        providers: [{ id: "mystery", enabled: true, apiKeyEnv: "NOSHIP_KEY", resetUtcHour: 0 }],
        runtime: { dailyBudgetDefault: 1, freeOnly: true },
      },
      { messages: [{ role: "user", content: "hi" }] },
      { waterfall: ["mystery"], dailyBudgetUsd: 1 },
      "auto",
      "mcp-delegate",
      loadState(),
    );
    assert.equal(picked.selected.length, 0);
    assert.equal(picked.skipped[0].reason, "free_only");
  });

  it("H4 and M6 block rebinding and non-global addresses", async () => {
    for (const address of ["100.64.0.1", "64:ff9b::1", "2002::1"]) assert.equal(isPrivateAddress(address), true);
    let calls = 0;
    setLookupForTests((hostname, opts, cb) => {
      calls += 1;
      const address = calls === 1 ? "93.184.216.34" : "127.0.0.1";
      if (opts.all) cb(null, [{ address, family: 4 }]);
      else cb(null, address, 4);
    });
    await assert.rejects(() => fetchClean("http://rebind.example/", { config: { runtime: { blobSpilloverDir: path.join(home, "blobs") } } }), /blocked/);
    setLookupForTests(null);
  });

  it("rejects UNC images, spoofed png files, lookalike hosts, bad Host, and forwarded writes", async () => {
    await assert.rejects(() => readImageCached({ path: "\\\\server\\share\\a.png" }, config), /UNC|device/);
    const spoof = path.join(home, "spoof.png");
    fs.writeFileSync(spoof, "not-an-image");
    await assert.rejects(() => readImageCached({ path: spoof }, config), /recognized image/);
    const { setReconcileOptionsForTests, maybeReconcileOpenRouterCost, pendingReconcileCount, resetReconcileForTests } = await import("../src/reconcile.js");
    resetReconcileForTests();
    setReconcileOptionsForTests({ delayMs: 10 });
    process.env.NOSHIP_KEY = "fake";
    maybeReconcileOpenRouterCost({
      config: { settings: { reconcileOpenRouterCosts: true } },
      provider: { isFree: false, baseUrl: "https://evil-openrouter.ai/v1", apiKeyEnv: "NOSHIP_KEY" },
      usage: {},
      generationId: "gen-evil",
    });
    assert.equal(pendingReconcileCount(), 0);

    const started = Date.now();
    assert.equal(globMatch("a".repeat(60), "*a*a*a*a*a*b"), false);
    assert.equal(Date.now() - started < 200, true);
    assert.equal(hostIsLocal("[::1].evil.com"), false);
    assert.equal(hostIsLocal("[::1]"), true);

    const proxy = createProxyServer({
      settings: { loopThreshold: 3 },
      profiles: { auto: { waterfall: ["mock"] } },
      providers: [{ id: "mock", dialect: "openai", baseUrl: "http://127.0.0.1:9/v1", model: "m", enabled: true }],
      runtime: { host: "127.0.0.1", port: 0, tunnel: false, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1024 },
    });
    const port = await listen(proxy);
    const forwarded = await fetch(`http://127.0.0.1:${port}/api/config`, { headers: { "x-real-ip": "8.8.8.8" } });
    assert.equal(forwarded.status, 403);
    await close(proxy);

    const dash = fs.readFileSync(path.join(ROOT, "src", "dashboard.html"), "utf8");
    assert.match(dash, /Use Clear to remove the key/);
    assert.match(dash, /loadBalances\(\)\.then/);
  });

  it("reconciles midnight UTC spend onto the original day", () => {
    resetMemoryForTests();
    const state = loadState();
    const late = new Date("2026-12-22T23:59:00Z");
    recordCompletion(state, {
      isFree: false,
      costUsd: 0.01,
      costSource: "estimated",
      generationId: "gen-midnight",
      agent: "default",
      profile: "auto",
      provider: "paid",
      model: "m",
    }, late);
    state.recent = [];
    const ok = reconcileRecentCost(state, { generationId: "gen-midnight", actualCost: 0.03, now: new Date("2026-12-23T00:01:00Z") });
    assert.equal(ok, true);
    assert.equal(Number(state.days["2026-12-22"].paidSpendUsd.toFixed(6)), 0.03);
    assert.equal(state.days["2026-12-23"], undefined);
  });

  it("M1 M2 M3 M7 and M8 close the reviewed gaps", async () => {
    const anatomy = buildPrefixAnatomy({
      messages: [{ role: "system", content: "intro\n```sh\n# export GROQ_API_KEY=gsk_FAKEFAKEFAKEFAKE1234\n```\n## Client ACME-CORP acquisition plan" }],
      tools: [],
    });
    const blob = JSON.stringify(anatomy);
    assert.equal(blob.includes("gsk_FAKEFAKEFAKEFAKE1234"), false);
    assert.equal(blob.includes("ACME-CORP"), false);
    assert.equal(anatomy.systemSections.every((section) => section.label.startsWith("section #")), true);

    const diet = applySchemaDiet([{
      type: "function",
      function: {
        name: "f",
        strict: true,
        parameters: {
          type: "object",
          properties: { o: { $ref: "#/$defs/title" }, c: { type: "object", default: { title: "keep-me", strict: true } } },
          $defs: { title: { type: "string" } },
        },
      },
    }], { compression: "aggressive" }, {});
    assert.equal(diet.tools[0].additionalProperties, undefined);
    assert.equal(diet.tools[0].function.additionalProperties, undefined);
    assert.equal(diet.tools[0].function.parameters.$defs.title.type, "string");
    assert.deepEqual(diet.tools[0].function.parameters.properties.c.default, { title: "keep-me", strict: true });

    for (const dialect of ["gemini", "anthropic"]) {
      let hits = 0;
      const upstream = http.createServer((req, res) => {
        hits += 1;
        req.resume();
        req.on("end", () => {
          if (hits === 1) {
            res.writeHead(200, { "content-type": "text/html" });
            res.end("<html>oops</html>");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "recovered" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        });
      });
      const upPort = await listen(upstream);
      process.env.NOSHIP_KEY = "fake";
      const proxy = createProxyServer({
        settings: { loopThreshold: 99, requestTimeoutMs: 5000, historyTruncation: "off" },
        profiles: { auto: { compression: "off", waterfall: ["bad", "good"], dailyBudgetUsd: 1 } },
        providers: [
          { id: "bad", dialect, baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeyEnv: "NOSHIP_KEY", model: "m", isFree: true, supportsTools: true, supportsVision: true, enabled: true },
          { id: "good", dialect: "openai", baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKeyEnv: "NOSHIP_KEY", model: "m", isFree: true, supportsTools: true, supportsVision: true, enabled: true },
        ],
        runtime: { host: "127.0.0.1", port: 0, proxyApiKey: "", dailyBudgetDefault: 1, blobSpilloverDir: path.join(home, "blobs"), maxBodyBytes: 1e7 },
      });
      const port = await listen(proxy);
      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      });
      const json = await res.json();
      assert.equal(res.status, 200);
      assert.equal(json.choices[0].message.content, "recovered");
      await close(proxy);
      await close(upstream);
    }

    const initHome = fs.mkdtempSync(path.join(os.tmpdir(), "stingy-init-"));
    fs.writeFileSync(path.join(initHome, ".env"), "PORT=8787\n");
    const child = spawn(process.execPath, [BIN, "init"], { env: { ...process.env, STINGYROUTE_HOME: initHome } });
    let out = "";
    let sent = 0;
    const answers = ["", "", "", "", "", "", "", "", "n", "n"];
    const onData = (chunk) => {
      out += chunk;
      const prompts = (out.match(/\?: |\? \[y\/N\]: |key: |none\): /g) || []).length;
      while (sent < prompts && sent < answers.length) {
        child.stdin.write(`${answers[sent]}\n`);
        sent += 1;
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve(null); }, 8000);
      child.on("exit", (value) => { clearTimeout(timer); resolve(value); });
    });
    assert.equal(out.includes("readline was closed"), false);
    assert.equal(code, 0);
    fs.rmSync(initHome, { recursive: true, force: true });

    const blocker = http.createServer();
    const busy = await listen(blocker);
    await assert.rejects(
      () => listenProxy({ runtime: { host: "127.0.0.1", port: busy, proxyApiKey: "" }, providers: [], profiles: {}, settings: {} }),
      /already in use/,
    );
    await close(blocker);
  });
});
