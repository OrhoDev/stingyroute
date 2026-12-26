# StingyRoute docs and metadata scrub spec

For Workload P. Audited read-only against GitHub `OrhoDev/stingyroute` `main` at `a63b0bd047906fcbad6b55e918db0b0d36784332` on December 26, 2026. Wording follows `/workspace/stingyroute_README_draft.md` and `/workspace/stingyroute_prelaunch_checklist.md`.

Apply only on top of Phase 2 Wave 3 (`feat/phase-2-wave3`, `67f2671`) or a `main` that contains it. Wave 3 is not on GitHub, so these line numbers refer to `main` and may have shifted. Match on the exact before text. If Wave 3 already changed a block, merge the new wording into the Wave 3 version instead of overwriting it. The four small drafts are full replacements for the `main` versions; diff them against Wave 3 first and keep any Wave 3 additions.

This spec writes the em dash character as `[U+2014]` so the spec itself contains none. In the source files, search for that Unicode character.

## Counts

| File | Stale claim lines | Subscription-first lines | GitHub Pages 404 links | Em dashes |
| --- | ---: | ---: | ---: | ---: |
| `docs/docs.html` | 8 | 15 | 2 | 0 |
| `docs/index.html` | 1 | 0 | 3 | 0 |
| `docs/install.txt` | 0 | 2 | 2 | 0 |
| `docs/llms.txt` | 0 | 0 | 3 | 0 |
| `.claude-plugin/plugin.json` | 0 | 0 | 1 | 0 |
| `skills/stingyroute/SKILL.md` | 0 | 2 | 1 | 0 |
| `package.json` | 0 | 0 | 0 | 0 |
| `bin/stingyroute.js` | 0 | 3 | 0 | 2 |
| **Total** | **9** | **22** | **12** | **2** |

Counting rules:
- Stale claim lines are the lines that describe the old DeepSeek eval, give its data, or draw conclusions from it. Table markup and the metadata phrase "the verified benchmark" (`docs/docs.html` line 7) are not counted, but both are replaced.
- Subscription-first lines are headings, table rows, or prompts that put subscription passthrough ahead of API keys or present it as a primary option. Neutral technical mentions are listed separately per file and stay as they are.
- GitHub Pages links count every occurrence, including canonical, Open Graph, and structured-data metadata.
- Em dashes count occurrences of U+2014. No encoded em dash entities were found.

## Links

The repo is private and `has_pages` is `false`. On December 26, 2026, `https://orhodev.github.io/stingyroute/`, `/docs.html`, `/install.txt`, and `/llms.txt` all returned 404.

Until Pages is enabled and verified, the four ready-to-drop files use GitHub repository URLs. Those become readable when the repo is made public. Absolute URLs are used because the plugin skill and `llms.txt` can be read outside the repository.

| Current URL | Until Pages is live | After Pages is enabled from `main` / `docs` and returns 200 |
| --- | --- | --- |
| `https://orhodev.github.io/stingyroute/` | `https://github.com/OrhoDev/stingyroute` | `https://orhodev.github.io/stingyroute/` |
| `https://orhodev.github.io/stingyroute/docs.html` | `https://github.com/OrhoDev/stingyroute/blob/main/docs/docs.html` | `https://orhodev.github.io/stingyroute/docs.html` |
| `https://orhodev.github.io/stingyroute/install.txt` | `https://github.com/OrhoDev/stingyroute/blob/main/docs/install.txt` | `https://orhodev.github.io/stingyroute/install.txt` |
| `https://orhodev.github.io/stingyroute/llms.txt` | `https://github.com/OrhoDev/stingyroute/blob/main/docs/llms.txt` | `https://orhodev.github.io/stingyroute/llms.txt` |

In Markdown files inside the repo, relative paths such as `docs/docs.html` also work. Navigation inside the two HTML pages is already relative and needs no change.

Canonical, `og:url`, and JSON-LD URLs in the HTML pages are metadata, not navigation. Leave them pointing at Pages if Pages will be enabled before the repo goes public. If the repo will go public without Pages, change those metadata URLs to the GitHub equivalents above. If Pages is already live when Workload P applies this, restore the Pages URLs in the four small files.

## Ready-to-drop files

| Draft | Copy to |
| --- | --- |
| `/workspace/stingyroute-scrub-drafts/install.txt` | `docs/install.txt` |
| `/workspace/stingyroute-scrub-drafts/llms.txt` | `docs/llms.txt` |
| `/workspace/stingyroute-scrub-drafts/plugin.json` | `.claude-plugin/plugin.json` |
| `/workspace/stingyroute-scrub-drafts/SKILL.md` | `skills/stingyroute/SKILL.md` |

## `docs/docs.html`

Counts: 8 stale claim lines, 15 subscription-first lines, 2 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 8 | 404 link | <code>&lt;link rel="canonical" href="https://orhodev.github.io/stingyroute/docs.html" /&gt;</code> |
| 13 | 404 link | <code>&lt;meta property="og:url" content="https://orhodev.github.io/stingyroute/docs.html" /&gt;</code> |
| 115 | Subscription-first | <code>&lt;li&gt;&lt;a href="#subscriptions"&gt;Claude and ChatGPT subscriptions&lt;/a&gt;&lt;/li&gt;</code> |
| 203 | Subscription-first | <code>&lt;h3&gt;Subscription or API keys&lt;/h3&gt;</code> |
| 207 | Subscription-first | <code>&lt;thead&gt;&lt;tr&gt;&lt;th&gt;&lt;/th&gt;&lt;th&gt;Subscription on&lt;/th&gt;&lt;th&gt;Subscription off (API keys)&lt;/th&gt;&lt;/tr&gt;&lt;/thead&gt;</code> |
| 209 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;&lt;code&gt;claude&lt;/code&gt;&lt;/td&gt;&lt;td&gt;Keeps your Pro/Max login. Removes &lt;code&gt;ANTHROPIC_API_KEY&lt;/code&gt;, &lt;code&gt;ANTHROPIC_AUTH_TOKEN&lt;/code&gt;, and &lt;code&gt;ANTHROPIC_MODEL=auto&lt;/code&gt;.&lt;/td&gt;&lt;td&gt;Sets &lt;code&gt;ANTHROPIC_AUTH_TOKEN&lt;/code&gt; to &lt;code&gt;PROXY_API_KEY&lt;/code&gt; and removes &lt;code&gt;ANTHROPIC_API_KEY&lt;/code&gt;.&lt;/td&gt;&lt;/tr&gt;</code> |
| 210 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;&lt;code&gt;codex&lt;/code&gt;&lt;/td&gt;&lt;td&gt;Uses your ChatGPT login through &lt;code&gt;requires_openai_auth&lt;/code&gt;.&lt;/td&gt;&lt;td&gt;Uses &lt;code&gt;STINGYROUTE_API_KEY&lt;/code&gt;, set to &lt;code&gt;PROXY_API_KEY&lt;/code&gt;.&lt;/td&gt;&lt;/tr&gt;</code> |
| 219 | Subscription-first | <code>&lt;thead&gt;&lt;tr&gt;&lt;th&gt;&lt;/th&gt;&lt;th&gt;Subscription passthrough&lt;/th&gt;&lt;th&gt;API keys&lt;/th&gt;&lt;/tr&gt;&lt;/thead&gt;</code> |
| 221 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;Where requests go&lt;/td&gt;&lt;td&gt;Anthropic or ChatGPT only, except turns you choose to offload&lt;/td&gt;&lt;td&gt;Your provider waterfall, with failover&lt;/td&gt;&lt;/tr&gt;</code> |
| 222 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;Request body&lt;/td&gt;&lt;td&gt;Native format. Only tool output is trimmed, unless you opt in to a Codex booster or keep-warm.&lt;/td&gt;&lt;td&gt;Optimized per provider, and converted between formats when needed&lt;/td&gt;&lt;/tr&gt;</code> |
| 223 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;Spend and budgets&lt;/td&gt;&lt;td&gt;Counted as $0. Plan limits apply.&lt;/td&gt;&lt;td&gt;Billed per token, with daily caps&lt;/td&gt;&lt;/tr&gt;</code> |
| 231 | Subscription-first | <code>&lt;h2&gt;Claude and ChatGPT subscriptions&lt;/h2&gt;</code> |
| 232 | Subscription-first | <code>&lt;p&gt;StingyRoute can sit between your own unmodified Claude Code or Codex CLI and the first-party service your plan already uses. Requests keep their native format, so prompt caching keeps working. Only &lt;a href="#tool-trimming"&gt;tool output is trimmed&lt;/a&gt;, the same way on every turn. Your plan has no per-token price, so these turns count as $0 and stay out of the spend and budget figures.&lt;/p&gt;</code> |
| 367 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;Claude Code&lt;/td&gt;&lt;td&gt;API keys: &lt;code&gt;ANTHROPIC_BASE_URL=http://127.0.0.1:8787&lt;/code&gt; plus &lt;code&gt;ANTHROPIC_AUTH_TOKEN&lt;/code&gt;. Pro/Max plan: &lt;a href="#subscriptions"&gt;subscription setup&lt;/a&gt;&lt;/td&gt;&lt;/tr&gt;</code> |
| 368 | Subscription-first | <code>&lt;tr&gt;&lt;td&gt;Codex CLI&lt;/td&gt;&lt;td&gt;API keys: custom provider with &lt;code&gt;wire_api = "responses"&lt;/code&gt;, function tools only. Plus/Pro plan: &lt;a href="#subscriptions"&gt;subscription setup&lt;/a&gt;&lt;/td&gt;&lt;/tr&gt;</code> |
| 460 | Subscription-first | <code>&lt;h2&gt;Tool output trimming on subscriptions&lt;/h2&gt;</code> |
| 518 | Subscription-first | <code>&lt;p&gt;StingyRoute can save tokens for consumer and flat-rate subscriptions without proxying OAuth. Hooks, MCP, and clip never read, store, or forward Claude, Google, OpenAI, Cursor, or Copilot login tokens.&lt;/p&gt;</code> |
| 579 | Stale claim | <code>&lt;p&gt;On 23 December 2026, a paid A/B eval (&lt;code&gt;scripts/eval-quality.js&lt;/code&gt;) ran the same six exact-recall tasks twice on &lt;code&gt;deepseek/deepseek-v4-flash&lt;/code&gt; through OpenRouter, in &lt;code&gt;paid-only&lt;/code&gt; mode.&lt;/p&gt;</code> |
| 584 | Stale claim | <code>&lt;tr&gt;&lt;td&gt;Settings&lt;/td&gt;&lt;td&gt;&lt;code&gt;compression: off&lt;/code&gt;, &lt;code&gt;outputStyle: off&lt;/code&gt;&lt;/td&gt;&lt;td&gt;&lt;code&gt;compression: aggressive&lt;/code&gt;, &lt;code&gt;outputStyle: terse&lt;/code&gt;&lt;/td&gt;&lt;/tr&gt;</code> |
| 585 | Stale claim | <code>&lt;tr&gt;&lt;td&gt;Tasks passed&lt;/td&gt;&lt;td&gt;6/6&lt;/td&gt;&lt;td&gt;6/6&lt;/td&gt;&lt;/tr&gt;</code> |
| 586 | Stale claim | <code>&lt;tr&gt;&lt;td&gt;Tokens sent&lt;/td&gt;&lt;td&gt;15,375&lt;/td&gt;&lt;td&gt;8,245&lt;/td&gt;&lt;/tr&gt;</code> |
| 587 | Stale claim | <code>&lt;tr&gt;&lt;td&gt;Cost (OpenRouter &lt;code&gt;usage.cost&lt;/code&gt;)&lt;/td&gt;&lt;td&gt;$0.00145&lt;/td&gt;&lt;td&gt;$0.00075&lt;/td&gt;&lt;/tr&gt;</code> |
| 591 | Stale claim | <code>&lt;p&gt;With compression on, the model was sent 46% fewer tokens and the cost was 48% lower, with the same 6/6 score. The run with compression missed no fact that the run without it got right.&lt;/p&gt;</code> |
| 592 | Stale claim | <code>&lt;p&gt;The big savings came from noisy HTML and ANSI logs. File reads and some JSON stayed slightly larger with compression, because those paths keep source text as it is and terse adds one system line.&lt;/p&gt;</code> |
| 593 | Stale claim | <code>&lt;p&gt;This is one run on one model. It is not a guarantee for every model, prompt, or provider.&lt;/p&gt;</code> |

Retained technical mentions (no change needed): lines 156, 164, 165, 174, 214, 234, 235, 236, 237, 241, 242, 252, 254, 255, 264, 267, 269, 270, 382, 417, 447, 448, 461, 479, 487, 530, 531, 549, 566, 567, 572.

Line 46 uses an en dash (U+2013) as a CSS list bullet. It is not an em dash. Optional change: replace the bullet character with `-`.

### Title (line 6)

Before:

~~~html
  <title>StingyRoute docs: routing, providers, client setup, and benchmarks</title>
~~~

After:

~~~html
  <title>StingyRoute docs: spend control, prompt-cache debugging, and client setup</title>
~~~

### Meta description (line 7)

Before:

~~~html
  <meta name="description" content="Full StingyRoute documentation: quick start and CLI, routing modes, providers and models, profiles and daily budgets, client setup, cache-safe optimization, hooks and MCP, tunnel and security, and the verified benchmark." />
~~~

After:

~~~html
  <meta name="description" content="Full StingyRoute documentation: quick start with your own API keys, CLI, daily budgets, client setup, cache-safe optimization, Claude Code auto-mode passthrough, hooks and MCP, tunnel and security, and fixture replay benchmarks." />
~~~

### Social description (line 11)

Before:

~~~html
  <meta property="og:description" content="Full documentation for StingyRoute, the local cost-saving proxy for coding agents." />
~~~

After:

~~~html
  <meta property="og:description" content="Full documentation for StingyRoute, a local proxy for spend control, prompt-cache debugging, and computer-use optimization for coding agents." />
~~~

### Social description (line 17)

Before:

~~~html
  <meta name="twitter:description" content="Full documentation for StingyRoute, the local cost-saving proxy for coding agents." />
~~~

After:

~~~html
  <meta name="twitter:description" content="Full documentation for StingyRoute, a local proxy for spend control, prompt-cache debugging, and computer-use optimization for coding agents." />
~~~

### Lead (line 109)

Before:

~~~html
    <p class="lead">StingyRoute is a local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done. It keeps prompt prefixes cache-stable, slims bulky tool output, and stops identical tool-call loops before they burn quota. Your API keys stay on your machine.</p>
~~~

After:

~~~html
    <p class="lead">StingyRoute is a local proxy for spend control, prompt-cache debugging, and computer-use optimization for coding agents. Use it with your own API keys. It trims and deduplicates repeated tool output without changing anything the provider has already cached, passes Claude Code auto-mode checks through untouched, and stops runaway agents with errors each client treats as final. Your API keys stay on your machine.</p>
~~~

### Contents entry (line 115)

Before:

~~~html
      <li><a href="#subscriptions">Claude and ChatGPT subscriptions</a></li>
~~~

After:

~~~html
      <li><a href="#subscriptions">Advanced: local subscription passthrough</a></li>
~~~

### Quick start heading (line 131)

Before:

~~~html
      <h2>Quick start and CLI commands</h2>
~~~

After:

~~~html
      <h2>Quick start with your own API keys and CLI commands</h2>
~~~

### Quick start API-key note (line 136)

Before:

~~~html
      <p>The proxy listens on <code>http://127.0.0.1:8787</code>, and the dashboard is at <code>http://127.0.0.1:8787/</code>. Requires Node.js 20 or newer. There are no npm dependencies. On Windows you can also double-click <code>start-stingyroute.bat</code>.</p>
~~~

After:

~~~html
      <p>The proxy listens on <code>http://127.0.0.1:8787</code>, and the dashboard is at <code>http://127.0.0.1:8787/</code>. Requires Node.js 20 or newer. There are no npm dependencies. On Windows you can also double-click <code>start-stingyroute.bat</code>.</p>
      <p><code>init</code> asks for your provider API keys. Paste the ones you have and leave the rest blank. Subscription passthrough stays off unless you turn it on yourself.</p>
~~~

### Wrapper heading (line 203)

Before:

~~~html
      <h3>Subscription or API keys</h3>
~~~

After:

~~~html
      <h3>API keys or optional subscription passthrough</h3>
~~~

### Wrapper intro (line 204)

Before:

~~~html
      <p>The wrapper reads the same switches that <code>setup claude-sub</code> and <code>setup codex-sub</code> set.</p>
~~~

After:

~~~html
      <p>The wrapper uses API keys by default. It reads the same switches that <code>setup claude-sub</code> and <code>setup codex-sub</code> set, which are described under <a href="#subscriptions">Advanced: local subscription passthrough</a>.</p>
~~~

### Put API keys first in the wrapper table (lines 207-210)

Before:

~~~html
          <thead><tr><th></th><th>Subscription on</th><th>Subscription off (API keys)</th></tr></thead>
          <tbody>
            <tr><td><code>claude</code></td><td>Keeps your Pro/Max login. Removes <code>ANTHROPIC_API_KEY</code>, <code>ANTHROPIC_AUTH_TOKEN</code>, and <code>ANTHROPIC_MODEL=auto</code>.</td><td>Sets <code>ANTHROPIC_AUTH_TOKEN</code> to <code>PROXY_API_KEY</code> and removes <code>ANTHROPIC_API_KEY</code>.</td></tr>
            <tr><td><code>codex</code></td><td>Uses your ChatGPT login through <code>requires_openai_auth</code>.</td><td>Uses <code>STINGYROUTE_API_KEY</code>, set to <code>PROXY_API_KEY</code>.</td></tr>
~~~

After:

~~~html
          <thead><tr><th></th><th>Subscription off (API keys)</th><th>Subscription on</th></tr></thead>
          <tbody>
            <tr><td><code>claude</code></td><td>Sets <code>ANTHROPIC_AUTH_TOKEN</code> to <code>PROXY_API_KEY</code> and removes <code>ANTHROPIC_API_KEY</code>.</td><td>Keeps your Pro/Max login. Removes <code>ANTHROPIC_API_KEY</code>, <code>ANTHROPIC_AUTH_TOKEN</code>, and <code>ANTHROPIC_MODEL=auto</code>.</td></tr>
            <tr><td><code>codex</code></td><td>Uses <code>STINGYROUTE_API_KEY</code>, set to <code>PROXY_API_KEY</code>.</td><td>Uses your ChatGPT login through <code>requires_openai_auth</code>.</td></tr>
~~~

### Put API keys first in the comparison table (lines 219-223)

Before:

~~~html
          <thead><tr><th></th><th>Subscription passthrough</th><th>API keys</th></tr></thead>
          <tbody>
            <tr><td>Where requests go</td><td>Anthropic or ChatGPT only, except turns you choose to offload</td><td>Your provider waterfall, with failover</td></tr>
            <tr><td>Request body</td><td>Native format. Only tool output is trimmed, unless you opt in to a Codex booster or keep-warm.</td><td>Optimized per provider, and converted between formats when needed</td></tr>
            <tr><td>Spend and budgets</td><td>Counted as $0. Plan limits apply.</td><td>Billed per token, with daily caps</td></tr>
~~~

After:

~~~html
          <thead><tr><th></th><th>API keys</th><th>Subscription passthrough</th></tr></thead>
          <tbody>
            <tr><td>Where requests go</td><td>Your provider waterfall, with failover</td><td>Anthropic or ChatGPT only, except turns you choose to offload</td></tr>
            <tr><td>Request body</td><td>Optimized per provider, and converted between formats when needed</td><td>Native format. Only tool output is trimmed, unless you opt in to a Codex booster or keep-warm.</td></tr>
            <tr><td>Spend and budgets</td><td>Billed per token, with daily caps</td><td>Counted as $0. Plan limits apply.</td></tr>
~~~

### Subscription section heading and terms (lines 231-232)

Before:

~~~html
      <h2>Claude and ChatGPT subscriptions</h2>
      <p>StingyRoute can sit between your own unmodified Claude Code or Codex CLI and the first-party service your plan already uses. Requests keep their native format, so prompt caching keeps working. Only <a href="#tool-trimming">tool output is trimmed</a>, the same way on every turn. Your plan has no per-token price, so these turns count as $0 and stay out of the spend and budget figures.</p>
~~~

After:

~~~html
      <h2>Advanced: local subscription passthrough</h2>
      <p>Optional and off by default. If you use Claude Code with a Claude Pro/Max login, or Codex CLI with a ChatGPT login, StingyRoute can sit in front of that CLI on your own machine and forward your own local login, unchanged, to Anthropic or OpenAI. Requests keep their native format, so prompt caching keeps working. Only <a href="#tool-trimming">tool output is trimmed</a>, the same way on every turn. Your plan has no per-token price, so these turns count as $0 and stay out of the spend and budget figures.</p>
      <p>Provider terms apply to you. <a href="https://www.anthropic.com/legal/aup">Anthropic's Usage Policy</a> (effective December 8, 2026) prohibits services that route requests through consumer subscriptions, and <a href="https://code.claude.com/docs/en/legal-and-compliance">Anthropic's Claude Code docs</a> say developers may not collect, store, or intermediate claude.ai credentials. Anthropic's gateway docs do describe pointing <code>ANTHROPIC_BASE_URL</code> at a gateway while your claude.ai login stays the active credential. Whether local passthrough fits those terms is your call, so read them before turning it on. If you would rather not think about it, use API keys.</p>
~~~

### Paid-only description (line 288)

Before:

~~~html
        <li><code>paid-only</code>: keeps the same strong paid model and spends less on it. Free providers are skipped, so there are no silent quality downgrades.</li>
~~~

After:

~~~html
        <li><code>paid-only</code>: keeps the same strong paid model and trims repeated or bulky tool output. Free providers are skipped, so there are no silent quality downgrades.</li>
~~~

### Model names intro (line 293)

Before:

~~~html
      <p>The primary way to use StingyRoute is to send one of these <code>model</code> values:</p>
~~~

After:

~~~html
      <p>To choose a model, send one of these <code>model</code> values:</p>
~~~

### Client setup link (line 367)

Before:

~~~html
            <tr><td>Claude Code</td><td>API keys: <code>ANTHROPIC_BASE_URL=http://127.0.0.1:8787</code> plus <code>ANTHROPIC_AUTH_TOKEN</code>. Pro/Max plan: <a href="#subscriptions">subscription setup</a></td></tr>
~~~

After:

~~~html
            <tr><td>Claude Code</td><td>API keys: <code>ANTHROPIC_BASE_URL=http://127.0.0.1:8787</code> plus <code>ANTHROPIC_AUTH_TOKEN</code>. Pro/Max plan: <a href="#subscriptions">optional local passthrough (advanced)</a></td></tr>
~~~

### Client setup link (line 368)

Before:

~~~html
            <tr><td>Codex CLI</td><td>API keys: custom provider with <code>wire_api = "responses"</code>, function tools only. Plus/Pro plan: <a href="#subscriptions">subscription setup</a></td></tr>
~~~

After:

~~~html
            <tr><td>Codex CLI</td><td>API keys: custom provider with <code>wire_api = "responses"</code>, function tools only. Plus/Pro plan: <a href="#subscriptions">optional local passthrough (advanced)</a></td></tr>
~~~

### Trimming heading (line 460)

Before:

~~~html
      <h2>Tool output trimming on subscriptions</h2>
~~~

After:

~~~html
      <h2>Tool output trimming in subscription passthrough</h2>
~~~

### Hooks intro (line 518)

Before:

~~~html
      <p>StingyRoute can save tokens for consumer and flat-rate subscriptions without proxying OAuth. Hooks, MCP, and clip never read, store, or forward Claude, Google, OpenAI, Cursor, or Copilot login tokens.</p>
~~~

After:

~~~html
      <p>StingyRoute hooks and MCP work with tools that manage their own login, without proxying OAuth. The hooks never rewrite Bash commands, so Claude Code auto mode does not pay for an extra classifier call per command. Hooks, MCP, and clip never read, store, or forward Claude, Google, OpenAI, Cursor, or Copilot login tokens.</p>
~~~

### Shadow Bill caveat (line 562)

Before:

~~~html
      <p>The dashboard at <code>http://127.0.0.1:8787/</code> shows savings, paid spend, tokens, free and cache rates, the provider waterfall, and a request feed. <code>stingyroute stats</code> prints the ledger in the terminal. Its <strong>USD Saved</strong> figure compares against the Shadow Bill, which prices the original unoptimized request at the configured baseline <code>SHADOW_BILL_INPUT_PER_1M</code> / <code>SHADOW_BILL_OUTPUT_PER_1M</code> (defaults $0.50 input and $2.00 output per 1M tokens). That baseline is a comparison yardstick, not any model's list price. The dashboard uses it only for models with no known price.</p>
~~~

After:

~~~html
      <p>The dashboard at <code>http://127.0.0.1:8787/</code> shows savings, paid spend, tokens, free and cache rates, the provider waterfall, and a request feed. <code>stingyroute stats</code> prints the ledger in the terminal. Its <strong>USD Saved</strong> figure compares against the Shadow Bill, which prices the original unoptimized request at the configured baseline <code>SHADOW_BILL_INPUT_PER_1M</code> / <code>SHADOW_BILL_OUTPUT_PER_1M</code> (defaults $0.50 input and $2.00 output per 1M tokens). That baseline is a placeholder comparison yardstick, not any model's list price, so treat dollar figures derived from it as estimates. The dashboard uses it only for models with no known price.</p>
~~~

### Retire the DeepSeek benchmark (lines 578-593)

Before:

~~~html
      <h2>Benchmark</h2>
      <p>On 23 December 2026, a paid A/B eval (<code>scripts/eval-quality.js</code>) ran the same six exact-recall tasks twice on <code>deepseek/deepseek-v4-flash</code> through OpenRouter, in <code>paid-only</code> mode.</p>
      <div class="table">
        <table>
          <thead><tr><th></th><th>Without compression</th><th>With compression</th></tr></thead>
          <tbody>
            <tr><td>Settings</td><td><code>compression: off</code>, <code>outputStyle: off</code></td><td><code>compression: aggressive</code>, <code>outputStyle: terse</code></td></tr>
            <tr><td>Tasks passed</td><td>6/6</td><td>6/6</td></tr>
            <tr><td>Tokens sent</td><td>15,375</td><td>8,245</td></tr>
            <tr><td>Cost (OpenRouter <code>usage.cost</code>)</td><td>$0.00145</td><td>$0.00075</td></tr>
          </tbody>
        </table>
      </div>
      <p>With compression on, the model was sent 46% fewer tokens and the cost was 48% lower, with the same 6/6 score. The run with compression missed no fact that the run without it got right.</p>
      <p>The big savings came from noisy HTML and ANSI logs. File reads and some JSON stayed slightly larger with compression, because those paths keep source text as it is and terse adds one system line.</p>
      <p>This is one run on one model. It is not a guarantee for every model, prompt, or provider.</p>
~~~

After:

~~~html
      <h2>Benchmark: deterministic fixture replay</h2>
      <p>The old claim is retired. Earlier versions of these docs said a DeepSeek eval sent 46% fewer tokens at 48% lower cost. That was a 6-task run on one cheap model, and it is not a number we stand behind anymore.</p>
      <p>What we measure now is <code>npm run bench</code>, a deterministic replay of recorded, anonymized Anthropic and OpenAI sessions (66 turns, including subagent lanes, workflow fan-out, compaction, and scheduled wakes):</p>
      <div class="table">
        <table>
          <thead><tr><th>Replay mode</th><th>Input cost</th></tr></thead>
          <tbody>
            <tr><td>Client direct, no proxy</td><td>$0.2651</td></tr>
            <tr><td>Through StingyRoute, split caching and line dedup off</td><td>$0.2160</td></tr>
            <tr><td>Through StingyRoute, split caching + line dedup</td><td>$0.1565</td></tr>
          </tbody>
        </table>
      </div>
      <p>That is <strong>27.5% lower input cost than the same replay with split caching and line dedup off</strong>, and up to 60.4% on the <code>api-agent-fleet</code> fixture. The <code>safeguards-passthrough</code> fixture shows 0.0% change, meaning those requests were forwarded byte-identical.</p>
      <p>This is a <strong>fixture replay of input cost</strong>, priced at list rates. It is not a live provider bill, it does not measure output tokens, and real sessions will vary. Dollar figures on the dashboard are estimates at API list price, not an invoice. Live provider-bill runs have not been published yet.</p>
~~~

### Move the subscription section

After applying the edits above, move the entire `<section id="subscriptions">` block (originally lines 230-281) to just before `<section id="benchmark">`, after the closing `</section>` of `tunnel-security`. Move its contents entry to just before the Benchmark entry in the contents list. Keep `id="subscriptions"` so existing links still work.

If Workload M changes the Shadow Bill pricing, update line 562 to match the new behavior instead of keeping the placeholder wording.

## `docs/index.html`

Counts: 1 stale claim lines, 0 subscription-first lines, 3 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 8 | 404 link | <code>&lt;link rel="canonical" href="https://orhodev.github.io/stingyroute/" /&gt;</code> |
| 13 | 404 link | <code>&lt;meta property="og:url" content="https://orhodev.github.io/stingyroute/" /&gt;</code> |
| 26 | 404 link | <code>"url": "https://orhodev.github.io/stingyroute/",</code> |
| 113 | Stale claim | <code>&lt;p&gt;In a paid A/B test on 23 December 2026, deepseek/deepseek-v4-flash ran the same six tasks twice and scored 6 out of 6 both times, before and after compression. With compression on, it was sent 46% fewer tokens (15,375 down to 8,245) and the cost was 48% lower ($0.00145 down to $0.00075).&lt;/p&gt;</code> |

Line 64 uses an en dash (U+2013) as a CSS list bullet. It is not an em dash. Optional change: replace the bullet character with `-`.

### Title (line 6)

Before:

~~~html
  <title>StingyRoute: local cost-saving proxy for coding agents</title>
~~~

After:

~~~html
  <title>StingyRoute: local spend control and prompt-cache debugging for coding agents</title>
~~~

### Meta description (line 7)

Before:

~~~html
  <meta name="description" content="StingyRoute is a local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done. Zero npm dependencies, Node.js 20+." />
~~~

After:

~~~html
  <meta name="description" content="StingyRoute: local spend control, prompt-cache debugging, and computer-use optimization for coding agents. Built so it never breaks your prompt cache or Claude Code auto mode. Bring your own API keys. Zero npm dependencies, Node.js 20+." />
~~~

### Social description (line 11)

Before:

~~~html
  <meta property="og:description" content="A local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done." />
~~~

After:

~~~html
  <meta property="og:description" content="Local spend control, prompt-cache debugging, and computer-use optimization for coding agents. Built so it never breaks your prompt cache or Claude Code auto mode." />
~~~

### Social description (line 17)

Before:

~~~html
  <meta name="twitter:description" content="A local proxy that sits between your coding agent and the model providers you already use, and spends less to get the same work done." />
~~~

After:

~~~html
  <meta name="twitter:description" content="Local spend control, prompt-cache debugging, and computer-use optimization for coding agents. Built so it never breaks your prompt cache or Claude Code auto mode." />
~~~

### Structured data description (line 25)

Before:

~~~html
    "description": "A standalone, zero-dependency local proxy that sits between your coding agent and LLM providers. It keeps prompt prefixes cache-stable, slims bulky tool output, and stops identical tool-call loops.",
~~~

After:

~~~html
    "description": "A standalone, zero-dependency local proxy for spend control, prompt-cache debugging, and computer-use optimization for coding agents. Bring your own API keys.",
~~~

### Landing copy and retired benchmark (lines 104-113)

Before:

~~~html
    <p>StingyRoute is a local proxy that sits between your coding agent and the model providers you already use. It can ride free-tier capacity when that is available, or stay on the same paid model and simply waste less, so the same work costs less and your keys stay on your machine.</p>

    <ul>
      <li>It can route free-first, or lock itself to free providers only.</li>
      <li>Paid-only mode stays on the same model and sends fewer tokens.</li>
      <li>It cleans bulky tool output without breaking cache, and stops identical tool-call loops.</li>
      <li>A local dashboard shows spend, cache, and the request feed.</li>
    </ul>

    <p>In a paid A/B test on 23 December 2026, deepseek/deepseek-v4-flash ran the same six tasks twice and scored 6 out of 6 both times, before and after compression. With compression on, it was sent 46% fewer tokens (15,375 down to 8,245) and the cost was 48% lower ($0.00145 down to $0.00075).</p>
~~~

After:

~~~html
    <p>StingyRoute is a local proxy that sits between your coding agent and the model providers you already pay for. Bring your own API keys. It trims and deduplicates repeated tool output without changing anything the provider has already cached, passes Claude Code auto-mode checks through untouched, stops runaway agents with errors each client treats as final, and shows you where your tokens and cache misses go on a local dashboard.</p>

    <ul>
      <li><strong>Cache-safe:</strong> earlier turns are never rewritten. Repeated lines in later tool output refer back to the earlier copy.</li>
      <li><strong>Auto-mode safe:</strong> Claude Code auto-mode checks pass through unchanged, and the hooks never rewrite Bash commands.</li>
      <li><strong>Computer use:</strong> optional screenshot dedup and pruning, DOM and accessibility-tree filtering, and a loop breaker for identical frames.</li>
      <li><strong>Spend control:</strong> daily paid budget caps, per-lane stops, and a local dashboard that shows spend and why a cache missed.</li>
    </ul>

    <p>In a deterministic fixture replay of 66 recorded, anonymized turns, split caching plus line dedup gave 27.5% lower input cost than the same replay with those two features off. This is a fixture replay of input cost at list prices, not a live provider bill. It does not measure output tokens, and real sessions will vary. See the <a href="docs.html#benchmark">benchmark details</a>.</p>
~~~

### Supported clients (line 117)

Before:

~~~html
      <li>Coding agents and clients: Claude Code, Claude Desktop, Cursor and Grok Build, Codex CLI, GitHub Copilot, Cline, OpenCode, Aider, and OpenBot.</li>
~~~

After:

~~~html
      <li>Coding agents and clients: Claude Code, Claude Desktop, Cursor and Grok Build, Codex CLI, Gemini CLI, GitHub Copilot, Cline, OpenCode, OpenClaw, Goose, Pi, Aider, and OpenBot.</li>
~~~

### Quick start note (line 124)

Before:

~~~html
    <p>Requires Node.js 20 or newer. There are no npm dependencies.</p>
~~~

After:

~~~html
    <p>Run <code>init</code> with your own provider API keys. Requires Node.js 20 or newer. There are no npm dependencies. Runs on <code>127.0.0.1</code> by default.</p>
~~~

### Advanced subscription link (line 126)

Before:

~~~html
    <p>Setting this up with a coding agent? Point it at <a href="install.txt">install.txt</a> and it can do the install and client setup in one go. Full documentation is in the <a href="docs.html">docs</a>.</p>
~~~

After:

~~~html
    <p>Setting this up with a coding agent? Point it at <a href="install.txt">install.txt</a> and it can do the install and client setup in one go. Full documentation is in the <a href="docs.html">docs</a>.</p>

    <p>Optional <a href="docs.html#subscriptions">local subscription passthrough</a> is an advanced setting, off by default. Read the provider terms there before turning it on.</p>
~~~

## `docs/install.txt`

Counts: 0 stale claim lines, 2 subscription-first lines, 2 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 60 | Subscription-first | <code>Claude Pro/Max or ChatGPT Plus/Pro subscription instead of API keys? Run one of</code> |
| 95 | Subscription-first | <code>5. Hooks and MCP for subscription tools</code> |
| 130 | 404 link | <code>More detail: docs/docs.html in the repository, or https://orhodev.github.io/stingyroute/docs.html</code> |
| 131 | 404 link | <code>Website: https://orhodev.github.io/stingyroute/</code> |

Retained technical mentions (no change needed): lines 68, 121.

Lines 61 to 65 continue the subscription block that starts on line 60. The draft moves that whole block to section 7, Advanced: local subscription passthrough.

Action: use `/workspace/stingyroute-scrub-drafts/install.txt`.

## `docs/llms.txt`

Counts: 0 stale claim lines, 0 subscription-first lines, 3 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 44 | 404 link | <code>- [Full documentation](https://orhodev.github.io/stingyroute/docs.html)</code> |
| 45 | 404 link | <code>- [Setup guide for coding agents](https://orhodev.github.io/stingyroute/install.txt)</code> |
| 46 | 404 link | <code>- [Website](https://orhodev.github.io/stingyroute/)</code> |

Action: use `/workspace/stingyroute-scrub-drafts/llms.txt`.

## `.claude-plugin/plugin.json`

Counts: 0 stale claim lines, 0 subscription-first lines, 1 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 9 | 404 link | <code>"homepage": "https://orhodev.github.io/stingyroute/",</code> |

Action: use `/workspace/stingyroute-scrub-drafts/plugin.json`.

## `skills/stingyroute/SKILL.md`

Counts: 0 stale claim lines, 2 subscription-first lines, 1 GitHub Pages links, 0 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 3 | Subscription-first | <code>description: Install, configure, troubleshoot, or use StingyRoute, a local cost-saving LLM proxy. Use when the user wants to cut LLM costs or use free tiers, route a coding agent (Claude Code, Codex CLI, Cursor / Grok Build, OpenBot, Cline, OpenCode, Aider) through StingyRoute, connect its hooks or stdio MCP server to subscription tools, or debug a StingyRoute setup.</code> |
| 8 | 404 link | <code>StingyRoute is a zero-dependency local proxy between a coding agent and LLM providers. It keeps prompt prefixes cache-stable, slims bulky tool output, and breaks identical tool-call loops. It runs on `http://127.0.0.1:8787` by default. Full reference: `docs/docs.html` or https://orhodev.github.io/stingyroute/install.txt</code> |
| 50 | Subscription-first | <code>### Subscription tools (hooks and MCP)</code> |

Retained technical mentions (no change needed): lines 43.

Line 8 calls the link a full reference but points to `install.txt`. The draft points it to `docs/docs.html`.

Action: use `/workspace/stingyroute-scrub-drafts/SKILL.md`.

## `package.json`

Counts: 0 stale claim lines, 0 subscription-first lines, 0 GitHub Pages links, 0 em dashes.

None of the four issue types found.

### Description (line 4)

Before:

~~~json
  "description": "Zero-dependency local LLM cost-saving proxy: free-tier TPM/TPD waterfall, cache-safe prefix alignment, DOM slimming, and loop breaker.",
~~~

After:

~~~json
  "description": "Zero-dependency local proxy for spend control, prompt-cache debugging, and computer-use optimization for coding agents. Bring your own API keys.",
~~~

### Keywords (lines 46-47)

Before:

~~~json
    "cost-saving",
    "cli"
~~~

After:

~~~json
    "cost-saving",
    "prompt-cache",
    "computer-use",
    "cli"
~~~

Do not replace the whole `package.json` from `main`. Wave 3 adds the `bench` script. Change only these fields. `homepage` already points to GitHub.

## `bin/stingyroute.js`

Counts: 0 stale claim lines, 3 subscription-first lines, 0 GitHub Pages links, 2 em dashes.

| Line | Issue | Exact text |
| ---: | --- | --- |
| 79 | Subscription-first | <code>stingyroute setup claude-sub [--local]    Use your Claude Pro/Max plan through StingyRoute</code> |
| 80 | Subscription-first | <code>stingyroute setup codex-sub [--local]     Use your ChatGPT Plus/Pro plan through StingyRoute</code> |
| 104 | Em dash | <code>console.log("StingyRoute init [U+2014] paste API keys you have. Leave blank to skip.\n");</code> |
| 171 | Subscription-first | <code>console.log("\nOn a Claude Pro/Max or ChatGPT Plus/Pro plan instead? Run:");</code> |
| 249 | Em dash | <code>if (rate == null &amp;#124;&amp;#124; !Number.isFinite(rate)) return "[U+2014]";</code> |

Retained technical mentions (no change needed): lines 18, 176, 194, 195, 219, 232, 234, 240.

### Help header (lines 75-81)

Before:

~~~js
  console.log(`StingyRoute: local LLM cost-saving proxy

Usage:
  stingyroute init
  stingyroute setup claude-sub [--local]    Use your Claude Pro/Max plan through StingyRoute
  stingyroute setup codex-sub [--local]     Use your ChatGPT Plus/Pro plan through StingyRoute
  stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel] [--local]
~~~

After:

~~~js
  console.log(`StingyRoute: local spend control, prompt-cache debugging, and computer-use optimization for coding agents

Usage (bring your own API keys):
  stingyroute init                          Configure your own provider API keys
  stingyroute start [--port 8787] [--host 127.0.0.1] [--tunnel] [--local]
~~~

### Move subscription commands to advanced help (line 92)

Before:

~~~js
  stingyroute clip [--mode aggressive|light] [--kind auto|dom|log|file|json] [--no-redact] [--dry-run] [--stdin] [--stdout] [--max-chars N]
~~~

After:

~~~js
  stingyroute clip [--mode aggressive|light] [--kind auto|dom|log|file|json] [--no-redact] [--dry-run] [--stdin] [--stdout] [--max-chars N]
Advanced: local subscription passthrough (optional, off by default, loopback only)
  stingyroute setup claude-sub [--local]    Forward your own local Claude Code login to Anthropic
  stingyroute setup codex-sub [--local]     Forward your own local Codex login to OpenAI
  Provider terms apply. See Anthropic's Usage Policy (effective December 8, 2026):
  https://www.anthropic.com/legal/aup
~~~

### Em dash in init prompt (line 104)

Before:

~~~js
  console.log("StingyRoute init [U+2014] paste API keys you have. Leave blank to skip.\n");
~~~

After:

~~~js
  console.log("StingyRoute init : paste API keys you have. Leave blank to skip.\n");
~~~

### Init closing message (line 171)

Before:

~~~js
  console.log("\nOn a Claude Pro/Max or ChatGPT Plus/Pro plan instead? Run:");
~~~

After:

~~~js
  console.log("\nAdvanced, optional: forward your own local Claude Code or Codex login (see provider terms):");
~~~

### Terms note after enabling passthrough (line 237)

Before:

~~~js
  console.log(lines.join("\n"));
~~~

After:

~~~js
  console.log(lines.join("\n"));
  console.log("Provider terms apply to you. Anthropic's Usage Policy (effective December 8, 2026) prohibits services that route requests through consumer subscriptions.");
  console.log("Read https://www.anthropic.com/legal/aup and https://code.claude.com/docs/en/legal-and-compliance before using subscription passthrough.");
~~~

### Em dash for missing rate (line 249)

Before:

~~~js
  if (rate == null || !Number.isFinite(rate)) return "[U+2014]";
~~~

After:

~~~js
  if (rate == null || !Number.isFinite(rate)) return "-";
~~~

These are text-only changes. Do not change command names, flags, or routing behavior.

## Outside the eight files

- `docs/robots.txt` line 4 and `docs/sitemap.xml` lines 4, 7, 10, and 13 also use `https://orhodev.github.io/stingyroute/`. They are correct once Pages is enabled. Leave them if Pages will be enabled; otherwise remove the sitemap reference or update it.
- The current Workload P file ownership list does not include `docs/llms.txt`, `.claude-plugin/plugin.json`, or `skills/stingyroute/SKILL.md`. Give P permission to edit those three files or apply them during integration.
- `test/fix-rescan-docs.test.js` on `main` requires the README to mention Origin 403 handling, `:free` suffixes, and the Shadow Bill defaults. Adopting the short README draft may fail that test. Check it when replacing the README.

## Verification

1. Search the eight files for `46%`, `48%`, `15,375`, `8,245`, `Use your Claude Pro/Max`, and `Use your ChatGPT Plus/Pro`. The only remaining mention of the old numbers should be the retirement note in `docs/docs.html`, matching the README.
2. Search for `orhodev.github.io/stingyroute/` and confirm each remaining URL returns 200, or is metadata covered by the link rules above.
3. Run `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8')); JSON.parse(require('fs').readFileSync('.claude-plugin/plugin.json','utf8'))"` and `node --check bin/stingyroute.js`.
4. Search the changed files for U+2014. The result must be empty.
5. Run `npm test` and `npm run bench`. Update tests that assert the old wording, and make sure the 27.5% figure still matches the benchmark output.
