import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];

// Just enough DOM to run the dashboard script. There is no HTML parser, so text can only ever stay text.
class Node {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.classList = { toggle() {} };
    this.className = "";
    this.hidden = false;
    this.open = false;
    this.own = "";
  }
  set textContent(value) { this.own = String(value); this.children = []; }
  get textContent() { return this.own + this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join(""); }
  set innerHTML(value) { throw new Error("innerHTML is not allowed: " + value); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.own = ""; this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener() {}
}

function boot() {
  const byId = new Map();
  for (const [, tag, attrs, id] of html.matchAll(/<([a-z0-9]+)\b([^<>]*?)\sid="([^"]+)"/g)) {
    const node = new Node(tag);
    node.hidden = /\shidden\b/.test(attrs);
    byId.set(id, node);
  }
  const document = {
    getElementById: (id) => byId.get(id) || null,
    createElement: (tag) => new Node(tag),
    createTextNode: (text) => { const node = new Node("#text"); node.textContent = text; return node; },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const pending = () => new Promise(() => {});
  const render = new Function("document", "fetch", "setInterval", "localStorage", "prompt", "navigator", script + "\nrender.now = renderNow;\nreturn render;")(
    document, pending, () => 0, { getItem: () => null }, () => null, {},
  );
  const $ = (id) => {
    assert.ok(byId.has(id), "missing #" + id);
    return byId.get(id);
  };
  return { render, $ };
}

const find = (node, tag) => [node, ...node.children.flatMap((child) => find(child, tag))].filter((item) => item.tag === tag);
const bust = (at = 1) => ({ at, reason: "tools_changed", model: "m", conversation: "c", wastedTokens: 2048 });
const tax = {
  tokens: 40000, cachedUsdPer100Turns: 0.4, activeAgents: 3, concurrentTokens: 120000, concurrentUsdPer100Turns: 1.2,
  cliffs: [
    { id: "claude", label: "Claude compaction zone", tokens: 200000, headroom: 160000 },
    { id: "gpt", label: "GPT-6.2 long-context price", tokens: 272000, headroom: 232000 },
  ],
  top: [{ label: "mcp__github", count: 40, tokens: 12000 }],
};

describe("dashboard rendering", () => {
  it("renders an empty payload with every fold closed", () => {
    const { render, $ } = boot();
    render({});
    assert.equal($("bustPill").textContent, "0 cache busts");
    assert.equal($("bustPill").className, "chip ok");
    for (const id of ["bustFold", "agentFold", "taxFold"]) assert.equal($(id).open, false, id);
    assert.equal($("taxLine").textContent, "No request with tools seen yet");
    assert.equal($("agentLine").textContent, "No hint headers seen");
    assert.equal($("diagFold").open, false);
  });

  it("opens the bust table when busts appear and respects a manual close", () => {
    const { render, $ } = boot();
    render({ cacheBusts: [bust()] });
    assert.equal($("bustFold").open, true);
    assert.equal($("bustPill").textContent, "1 cache bust");
    assert.equal($("bustPill").className, "chip bad");
    $("bustFold").open = false;
    render({ cacheBusts: [bust()] });
    assert.equal($("bustFold").open, false);
    render({ cacheBusts: [bust(2), bust()] });
    assert.equal($("bustFold").open, true);
    render({ cacheBusts: [] });
    assert.equal($("bustFold").open, false);
  });

  it("shows a card for each agent, and names from a project only as text", () => {
    const { render, $ } = boot();
    render.now([]);
    assert.match($("nowCards").textContent, /No agents seen lately/);
    render.now([{ text: { title: "<img src=x> · Claude", status: "NEEDS YOU", tone: "bad", lines: [["Changed", "1 file: a.js"]] } }]);
    assert.equal($("nowCards").textContent, "<img src=x> · ClaudeNEEDS YOUChanged: 1 file: a.js");
    assert.equal($("nowCards").children[0].className, "now-card bad");
  });

  it("summarizes the prefix tax and counts sessions, not agent rows", () => {
    const { render, $ } = boot();
    const row = (session, active) => ({ session, active, client: "claude", lastSeen: 0 });
    render({ prefixTax: tax, fleet: [row("a", true), row("a", true), row("b", true), row("c", false)] });
    assert.equal($("taxLine").textContent, "40,000 prefix tokens/turn · 2 active sessions · heaviest: mcp__github (12,000)");
  });

  it("shows GPT headroom only with Codex Sub on", () => {
    const { render, $ } = boot();
    render({ prefixTax: tax, subscription: { codex: false } });
    assert.match($("prefixTax").textContent, /Claude compaction zone/);
    assert.doesNotMatch($("prefixTax").textContent, /GPT/);
    render({ prefixTax: tax, subscription: { codex: true } });
    assert.match($("prefixTax").textContent, /GPT-6\.2 long-context price/);
  });

  it("summarizes subagents by main, aux and other agent requests", () => {
    const { render, $ } = boot();
    const row = (type, requests, offloaded) => ({ type, requests, offloaded, tokens: 10 });
    render({ subagents: { byType: [row("main", 12, 0), row("auxiliary", 5, 3), row("Explore", 1, 1)] } });
    assert.equal($("agentLine").textContent, "12 main requests · 3 of 5 aux requests offloaded · 1 of 1 subagent request offloaded");
  });

  it("offers to clear cooldowns only when a route is cooling down", () => {
    const { render, $ } = boot();
    render({ quotas: { groq: { cooldownUntil: 0 } } });
    assert.equal($("reset").hidden, true);
    render({ quotas: { groq: { cooldownUntil: Date.now() + 60000 } } });
    assert.equal($("reset").hidden, false);
  });

  it("says what the routing mode does", () => {
    const { render, $ } = boot();
    render({});
    assert.match($("modeHint").textContent, /free models first/);
    render({ globalFreeTierMode: "free-only" });
    assert.match($("modeHint").textContent, /Paid models are switched off/);
  });

  it("labels the two cache hit rates differently", () => {
    const { render, $ } = boot();
    render({ subscription: { claude: true } });
    assert.match($("kpis").textContent, /Paid today/);
    assert.match($("diag").textContent, /Paid API cache hit rate/);
    assert.match($("subStats").textContent, /Served from cache/);
  });

  it("lists used models first, folds unconfigured routes and switches the period", () => {
    const { render, $ } = boot();
    const usage = (provider, model, requests, freeRequests = 0) => ({ provider, model, requests, freeRequests, inputTokens: 1000, outputTokens: 10, costUsd: 0 });
    render({
      quotas: {
        paid: { model: "big", isFree: false, hasKey: true },
        groq: { model: "llama", isFree: true, hasKey: true, rpd: 5, rpdLimit: 100 },
        idle: { model: "quiet", isFree: true, hasKey: false },
      },
      modelUsage: {
        today: [usage("paid", "big", 9), usage("claude-sub", "claude-x", 2), usage("groq", "llama", 3, 3)],
        all: [usage("groq", "llama", 40, 40)],
      },
    });
    const names = () => $("models").children.map((row) => row.children[0].children[0].textContent);
    assert.deepEqual(names(), ["llama", "claude-x", "big"]);
    assert.match($("models").textContent, /5 of 100 requests today/);
    assert.doesNotMatch($("models").textContent, /no key/);
    assert.match($("unconfiguredToggle").textContent, /1 unconfigured route$/);
    $("unconfiguredToggle").onclick();
    assert.deepEqual(names(), ["llama", "claude-x", "big", "quiet"]);
    assert.match($("models").textContent, /no key/);
    assert.deepEqual($("models").children.map((row) => row.className), ["", "", "", "unused"]);
    assert.match($("freeLine").textContent, /Free models today: 3 requests/);
    $("rangeAll").onclick();
    assert.match($("freeLine").textContent, /Free models all time: 40 requests/);
  });
});

describe("dashboard period and subscriptions", () => {
  const savings = (usd, count) => ({ netSaved: { usd, tokens: count }, cachePreserved: { usd, tokens: count } });

  it("switches every top figure with the period toggle", () => {
    const { render, $ } = boot();
    render({
      today: { paidSpendUsd: 0.0239 },
      todayTotals: { requests: 2, freeHits: 1, claudeSubRequests: 3 },
      todaySavings: savings(8.3998, 7881277),
      totals: { paidSpendUsd: 12.5, requests: 10, freeHits: 9, claudeSubRequests: 1056 },
      savings: savings(340.6194, 184083049),
    });
    assert.match($("kpis").textContent, /Paid today\$0\.0239/);
    assert.match($("kpis").textContent, /\$8\.3998.*7\.9M tokens/);
    assert.match($("subStats").textContent, /Claude turns3/);
    $("rangeAll").onclick();
    assert.match($("kpis").textContent, /Paid\$12\.50/);
    assert.match($("kpis").textContent, /\$340\.62184\.1M tokens/);
    assert.match($("subStats").textContent, /Claude turns1,056/);
  });

  it("hides the turn counter of a subscription that is off and unused", () => {
    const { render, $ } = boot();
    render({ subscription: { claude: true, codex: false } });
    assert.match($("subStats").textContent, /Claude turns/);
    assert.doesNotMatch($("subStats").textContent, /Codex turns/);
    render({ subscription: { claude: true, codex: true } });
    assert.match($("subStats").textContent, /Codex turns/);
  });
});

describe("dashboard safety and copy", () => {
  it("keeps untrusted values as text", () => {
    const { render, $ } = boot();
    const evil = '<img src=x onerror="alert(1)">';
    render({
      cacheBusts: [{ ...bust(), reason: evil, conversation: evil }],
      subagents: { byType: [{ type: evil, requests: 1, tokens: 1, offloaded: 0 }] },
      prefixTax: { ...tax, top: [{ label: evil, count: 1, tokens: 1 }] },
      fleet: [{ session: evil, agentType: evil, active: true, client: "claude", lastSeen: 0 }],
    });
    for (const id of ["cacheBusts", "subagentTypes", "prefixTop", "taxLine", "fleetRows"]) {
      assert.ok($(id).textContent.includes("<img"), id);
      assert.equal(find($(id), "img").length, 0, id);
    }
  });

  it("uses no HTML string sinks", () => {
    assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
  });

  it("has no em dashes and no external scripts or styles", () => {
    assert.equal(html.includes("\u2014"), false);
    assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+rel="stylesheet"|@import/);
  });
});
