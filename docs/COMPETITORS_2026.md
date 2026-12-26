# StingyRoute: 2026 Competitor and Positioning Research

Research date: December 26, 2026. All GitHub numbers (stars, forks, open issues, last push, latest release) were read from the GitHub API on December 26, 2026. StingyRoute baseline: Phase 2 Wave 3 integrated on feat/phase-2-wave3 (988 tests passing, npm run bench 27.5% input cost savings over "J off" on the J fixtures). OrhoDev/stingyroute is currently PRIVATE with 0 stars.

Scope rule: StingyRoute is infrastructure. Nothing below recommends prompt-rewriting, persona or coding-style skill injection.

---

## 1. Executive Summary (Blunt Verdict)

**Where StingyRoute sits.** StingyRoute is a technically careful local proxy in a market that is already crowded, loud, and skeptical. The "make coding agents cheaper" space in late 2026 is dominated by tools with tens of thousands of stars: Caveman (128.9k), OmniRoute (96.6k), RTK (91.2k), Headroom (82.6k), LiteLLM (66.2k), CLIProxyAPI (61.3k), sub2api (48.2k), context-mode (44.6k), claude-code-router (38.7k), 9router (33.7k). StingyRoute has 0 stars and is private. Engineering quality does not translate into attention by itself.

**The uncomfortable part.** Several competitors already do the same cache-safe things StingyRoute does, and some prove it better:
- **OptScale Kompressor** (only 105 stars, but the closest design twin) is built on the same rule StingyRoute uses ("the same input compresses to the same bytes, every turn"), has backward-only cross-message dedup, content-addressed handles with retrieval, Anthropic keep-warm with max_tokens 0 pings, cold-only recompaction, a corpus replay bench, and 2,416 tests. It publishes **real provider bill** results on Terminal-Bench 2.1: -22.7% on Codex/GPT-5.5 and -20% on Claude Code/Opus 5.5.
- **Caveman 5.x** is now a Go local proxy, not just a terse-output skill. It does cache-priced folding of old tool output, repeat-line folding into references, tool-list shrinking, keep-warm, per-ask model and effort routing ("Auto"), and claims 42.9% cheaper Claude Code sessions over 32 tasks with "0 cache busts".
- **Headroom** compresses only the "live zone" (new bytes), keeps the frozen prefix byte-identical, is reversible through retrieval, and wraps 16+ agents.
- **LiteLLM** ships a Claude subscription mode (lite claude --subscription) and cache-aware complexity routing.

So "cache-safe compression" is **not** a moat anymore. It is table stakes among serious tools.

**What StingyRoute's real moat is (narrow but real):**
1. **Agent-gateway correctness that others visibly get wrong or ignore.** Auto-mode safeguards passthrough (anthropic-beta including dangerous-tool-use-2026-09-03, safeguards, safeguard_results, fallback_check never offloaded), per-client non-retryable stop shaping (Claude Code/OpenCode 429 + x-should-retry: false, Gemini CLI "limit: 0", Cline/OpenClaw non-retryable 4xx, never 529), and hooks that never rewrite Bash commands. RTK issue #4627 (open, Oct 17, 2026) shows hook command rewrites make Claude Code auto mode send an extra local classifier request per rewritten Bash call, measured at 14.7% of one day's bill. StingyRoute's hook code explicitly says it does not rewrite commands with updatedInput, including in auto mode. That is a concrete, checkable advantage.
2. **Computer-use and browser-loop optimization** (unchanged-screenshot dedup on arrival, cold-boundary-only screenshot pruning, deterministic DOM/accessibility filtering with read_blob spill, identical-frame loop breaker). GitHub searches for screenshot dedup or browser-agent token compression turned up only tiny repos (largest relevant: TideSurf/core, 29 stars). No major competitor advertises this.
3. **Multi-runtime breadth with per-runtime behavior**: native Gemini inbound routes, OpenCode V2 / Goose / Pi / Cline / OpenClaw session detection, idle-gap scheduled-wake labeling. Most routers translate formats; few shape errors and lanes per runtime.
4. **Local, zero-dependency Node, no cloud account, no telemetry.**

**What is not a moat:** dashboards (cost-xray, claude-tap, ccglass, CCR all have them), credential pools (CCR, CLIProxyAPI, opencodex, teamclaude), keep-warm (Kompressor, Caveman, and OpenCode natively), free-first routing (9router, OmniRoute do it at huge scale), CLI output filters (RTK).

**#1 existential risk: Anthropic's policy on consumer subscription OAuth.**
- Anthropic Usage Policy, effective Dec 8, 2026, "Do Not Abuse Our Platform": "Resell, proxy, or otherwise provide access to Claude through unauthorized means, including services that route requests through consumer subscriptions or misrepresent the product or client being used." Source: https://www.anthropic.com/legal/aup
- Claude Code Legal and compliance docs: OAuth "is intended exclusively for purchasers of Claude Free, Pro, Max, Ultra, Team, and Enterprise subscription plans and is designed to support ordinary use of Claude Code and other native Anthropic applications"; developers "may not collect, store, or intermediate Claude.ai credentials or session tokens". Source: https://code.claude.com/docs/en/legal-and-compliance
- Enforcement history: Jan 9, 2026 server-side blocks on third-party tools using Pro/Max OAuth, with account bans; Feb 2026 terms clarification (The Register, Feb 20, 2026). CLIProxyAPI issue #2211 "claude code subscription banned" (Feb 28, 2026) shows users of subscription proxies getting "Your account has been disabled after an automatic review".
- Mitigating fact: Anthropic's own gateway docs describe the passthrough pattern StingyRoute uses: "Setting only [ANTHROPIC_BASE_URL], without a gateway credential or company sign-in, doesn't replace the subscription. Requests still route through the gateway, but a saved claude.ai login remains the active credential" and such gateways "must forward Authorization and the OAuth capability in anthropic-beta". Source: https://code.claude.com/docs/en/llm-gateway. So a local loopback proxy in front of unmodified Claude Code, forwarding the user's own login to Anthropic unchanged, is a documented configuration, not the banned "third-party harness spoofing" pattern. But the AUP wording ("proxy ... services that route requests through consumer subscriptions") is broad, and a public README that leads with "Claude Pro/Max" invites the accusation.
- OpenAI is more open: ChatGPT plan usage in third-party apps exists through "Sign in with ChatGPT" (terms effective Nov 4, 2026), but that is a partner flow. A local proxy forwarding Codex CLI's own ChatGPT login is lower risk than Anthropic, but account pooling and sharing are still the profile abuse systems target.

**#2 risk: benchmark credibility.** HN is primed to call token savers snake oil. The Sep 11, 2026 Quesma study (HN, 170 points, 84 comments) found RTK's "rtk gain" counter is bytes/4 of removed output, not money, and on Terminal-Bench 2.1 RTK did not make coding cheaper (DeepSeek task cost rose about 17%). StingyRoute's public README (main) still says "46% fewer tokens and the cost was 48% lower" from a 6/6 DeepSeek eval, and the Shadow Bill prices savings at a made-up $0.50/$2.00 baseline. Wave 3's 27.5% is a fixture replay of input cost, not a live bill. If those numbers lead the launch, expect a roasting.

**#3 risk: native runtime features.** Claude Code now has auto-compact windows (/autocompact, near 400K default on 1M models), idle compaction, MCP tool search on by default, /effort levels, /usage prompt-cache statistics with miss attribution, and recommendations. OpenCode has compaction, native OpenAI compaction, and optional cache warming. Anthropic's API offers server-side compaction and context editing. Each of these shrinks the slice a proxy can still save.

**Bottom line.** Do not launch as "another token compressor" or "use your Claude subscription everywhere". Launch as **"a local spend-control and cache debugger for coding agents that does not break prompt caches or Claude Code auto mode"**, lead with API-key/BYOK and multi-runtime guardrails, keep subscription passthrough optional, off by default, and clearly described as forwarding the user's own Claude Code login unchanged. Publish bill-based or clearly labeled fixture numbers before going public.

---

## 2. Competitor Matrix

Traction is GitHub stars on Dec 26, 2026. "Prefix-cache safety" is judged from each project's own README/docs/issues, not marketing.

| Tool | Category | Traction / status (Dec 26, 2026) | Primary mechanism | Prefix-cache safety | Subscription support | Multi-runtime | Pricing / license |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [Caveman](https://github.com/JuliusBrussee/caveman) | Output + input shrinker, local proxy | 128,850 stars; v5.1.0 Nov 30, 2026; pushed Dec 23 | Terse-output skill, local proxy "Read less" (trim-2 local 3.6 MB model, old-output folding, repeat folding, tool-list shrink), Auto model/effort routing, keep-warm | Claims "0 cache busts"; but trim-2 "reads your ask", old-output folding rewrites history when cache math pays, and "old thinking cleared" is listed as a provider trick | Yes, "your Claude Pro/Max login" | 30+ agents | Apache-2.0; Caveman Cloud paid tier |
| [OmniRoute](https://github.com/cheaper-inference/OmniRoute) | Free-tier router/gateway | 96,643 stars; v3.8.56 Dec 24, 2026 | 541 providers, 22 routing strategies, 4-tier fallback, 13 compression engines (RTK, Caveman, OmniGlyph), TLS fingerprint stealth | Mixed: has cache-optimized and session stickiness strategies, but round-robin/random strategies and stacked lossy compression exist | Yes, subscription tier in fallback | Many CLIs | MIT |
| [RTK](https://github.com/rtk-ai/rtk) | CLI hook output filter (+ optional proxy) | 91,240 stars; dev-1.4.1-rc builds daily | PreToolUse hook rewrites shell commands to rtk wrappers; 100+ command filters; pipelines; rtk-proxy daemon | Hook filters output before it enters history (safe by construction); proxy claims cache-safe | N/A (client side) | 18 tools | Apache-2.0 core; pipeline engine and rtk-proxy BUSL-1.1; RTK Pro paid |
| [Headroom](https://github.com/headroomlabs-ai/headroom) | Context compression proxy/library | 82,623 stars; v0.46.0 Dec 9, 2026 | Content-type compressors (JSON, AST code, Kompress model), live-zone only compression, CCR retrieval, output shaper | Live-zone design is cache-aware; issues #327 (cache hit drop, Apr 2026) and #4213 (prefix tracker lost, Oct 2026) show regressions happened | Docs issue #84 about Claude subscription setup; Copilot subscription mode | 16+ agents via wrap | Apache-2.0; Enterprise |
| [LiteLLM](https://github.com/BerriAI/litellm) | LLM gateway | 66,177 stars; v1.115.1 Dec 25, 2026 | 100+ providers, budgets, routing incl. complexity router with cache_aware_routing, session_affinity, user_turn classification | Optional cache-aware routing; general gateway, not compression | Yes, claude_subscription provider and lite claude --subscription | Claude Code, Codex, OpenCode, pi harness helpers | Open source core + enterprise |
| [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) | Subscription OAuth to API bridge | 61,343 stars; v8.1.38 Dec 25, 2026 | Wraps Claude Code, Codex, Antigravity, Grok logins as OpenAI/Gemini/Claude-compatible APIs; multi-account round-robin | Not a goal; round-robin across accounts | Core purpose | Many clients | MIT |
| [sub2api](https://github.com/Wei-Shaw/sub2api) | Subscription quota sharing gateway | 48,190 stars; v0.2.32 Dec 22, 2026 | Multi-account subscription distribution, API keys for users, billing, payments, sticky sessions | Sticky sessions | Core purpose (README warns of ToS risk) | Claude, OpenAI, Gemini, Grok | LGPL-3.0 |
| [context-mode](https://github.com/mksglu/context-mode) | Plugin/sandbox that keeps tool output out of context | 44,643 stars; v2.2.25 Dec 25, 2026 | Sandbox execution, SQLite FTS5 index, ctx_search retrieval, compaction snapshot | Does not rewrite provider traffic; changes what enters context at tool time | N/A | 11 agents | ELv2 (source-available) |
| [claude-code-router](https://github.com/musistudio/claude-code-router) | Local agent/provider control plane | 38,719 stars; v3.1.6 Nov 21, 2026; 1,200 open issues | Desktop app, provider routing, credential pools with 60 s cooldowns, fallbacks, logs and cost | Routing focus; credential pools | Provider logins imported where supported | Claude Code, Codex, OpenCode, Pi, Kimi, Grok, Kilo, ZCode | MIT |
| [9router](https://github.com/decolua/9router) | Free-tier router + token saver | 33,697 stars; 3,149 open issues; last release tag Jul 16, 2026 | Subscription to cheap to free fallback, RTK filters at proxy level, optional Headroom, Caveman and Ponytail prompt injection, multi-account | Weak by default historically: issue #5316 (Oct 2026) added session stickiness for fallback/round-robin; prompt injection changes system prompt | Yes | Claude Code, Codex, Cursor, Cline, OpenClaw, Gemini | MIT |
| [opencodex](https://github.com/lidge-jun/opencodex) | Universal provider proxy for Codex/Claude Code | 19,219 stars; v2.100.36 Dec 26, 2026 | Any model behind Codex/Claude Code, combos, ChatGPT account pool with thread affinity | Thread affinity kept, but rebinding on quota/failover allowed | Yes, OAuth for Anthropic, xAI, Kimi; disclaimer warns Anthropic may suspend accounts | Codex, Claude Code, Claude Desktop, Grok Build, OpenCode, Pi, Cline | MIT |
| [claude-relay-service](https://github.com/Wei-Shaw/claude-relay-service) | Self-hosted subscription relay | 12,891 stars; v1.1.316 Nov 5, 2026 | Subscription relay and sharing | Not a goal | Core purpose (README warns of ToS risk) | Several | MIT |
| [Bifrost](https://github.com/maximhq/bifrost) | AI gateway | 10,683 stars; transports v2.9.2 Dec 18, 2026 | Go gateway, semantic caching, budgets | Semantic response caching is unsafe for agent turns | No | Generic | Apache-2.0 |
| [cost-xray](https://github.com/tigerless-labs/cost-xray) | Cost attribution observability | 4,192 stars; v0.1.0 Dec 17, 2026 | Captures wire traffic, attributes cost per source down to one tool call, cache split | Read-only capture | Captures whatever the client uses | Claude Code, Codex | MIT |
| [lean-ctx](https://github.com/yvgude/lean-ctx) | Context gateway (MCP, hooks, proxy) | 4,091 stars; v3.12.29 Dec 26, 2026 | Selective reads, re-read references, shell hooks, optional proxy, cold prefix handling | Careful; proxy disabled for Claude Pro/Max logins (requests go direct) | Avoids proxying subscription | 30+ tools | Apache-2.0 engine |
| [OptScale Kompressor](https://github.com/hystax/optscale-kompressor) | Cache-safe deterministic compressor proxy | 105 stars; 2.8.1 Dec 25, 2026 | Deterministic content-type compression, backward-only dedup, recoverable handles, Anthropic keep-warm, cold recompact, bench replay | Core design rule | Works behind Claude Code base URL | Codex, Claude Code, OpenCode, Aider | MIT (engine), commercial OptScale AI |
| **StingyRoute** | Local spend-control router + cache debugger | Private, 0 stars; Wave 3 on feat/phase-2-wave3 | Cache-safe trimming, dedup, routing, guardrails, dashboard, bench | Core design rule, with safeguards passthrough fixtures | Optional, off by default, loopback only | Claude Code, Codex, OpenCode V2, Gemini CLI native, Cline, OpenClaw, Goose, Pi | MIT |

Other tools checked: [Portkey gateway](https://github.com/Portkey-AI/gateway) (13,571 stars, last release Jan 12, 2026; acquired by Palo Alto Networks in 2026), [Helicone](https://github.com/Helicone/helicone) (6,335 stars, last release Aug 2025; bought by Mintlify in March 2026, later taken over by Experiential Labs), [RouteLLM](https://github.com/lm-sys/RouteLLM) (5,805 stars, last push Aug 2024, effectively stale), [LLMLingua](https://github.com/microsoft/LLMLingua) (7,152 stars, research library, not agent-aware), [mcp-compressor](https://github.com/atlassian-labs/mcp-compressor) (154 stars, MCP schema surface shrinking), [teamclaude](https://github.com/KarpelesLab/teamclaude) (577 stars, multi-account pool), [antigravity-claude-proxy](https://github.com/badrisnarayanan/antigravity-claude-proxy) (4,151 stars, README recommends a throwaway Google account because of ban risk), [meridian](https://github.com/rynfar/meridian) (2,242 stars, runs Claude subscription through the Agent SDK for Pi/OpenCode), [Paritok](https://github.com/Paritok-official/paritok-4b-v1) (1,422 stars, 4B-model compression gateway that "strips tool-schema bloat" and "summarizes stale history"), [sqz](https://github.com/ojuschugh1/sqz) (687 stars). Vercel AI Gateway charges provider list price with no markup ($5/month free credit); Cloudflare AI Gateway core features are free, with a 5% fee on Unified Billing credits. These hosted gateways solve access, logging and budgets, not cache-safe token reduction.

---

## 3. Deep Dives by Category

### 3.1 OptScale Kompressor (closest design twin)

URL: https://github.com/hystax/optscale-kompressor

**What it does well**
- Deterministic engine: "no I/O, no clock and no randomness", content-addressed handles, 274 recorded vectors pinning outputs.
- Four enforced invariants: never larger, every shrink accounted for, deterministic, fail open.
- Backward-only cross-message dedup ("folds a run of lines that an earlier message already showed into a pointer. It only reads earlier messages").
- Anthropic profile compresses only the uncached tail, keeps cache alive with max_tokens: 0 pings every 4.5 minutes while tools run, switches to 1h TTL after the first idle gap over five minutes, and prices decisions on real cache prices and the 20-block lookback.
- Honest savings accounting: saved_net = saved_gross minus retrieved tokens, and it warns that summing gross savings over-counts because every turn re-compresses the same history.
- Benchmarks on real bills: Terminal-Bench 2.1, Codex/GPT-5.5 cost $107.89 to $83.40 (-22.7%), solve rate 82.2% vs 81.1%; Claude Code/Opus 5.5 bill $35.35 to $28.30 (-20%). It openly says four tasks account for the whole Claude Code net difference.
- Surfaces: wrap for codex/claude/opencode/aider, proxy for Chat Completions, Responses, Anthropic Messages and a WebSocket relay, MCP, stats dashboards.

**Weaknesses**
- 105 stars; Show HN got 2 points. Little community scrutiny or adoption.
- Linux and macOS focused install; Windows not listed in the quick install.
- Issues show rough edges: keep-warm pings for requests with no cache mark (#54), prefix-cache tracking sharing state across tenants (#11), retrieve loops (#57).
- Retrieval tool offered by the proxy adds a tool definition, which changes the tool block unless handled carefully.

**Head-to-head vs StingyRoute**
- Kompressor beats StingyRoute on benchmark credibility (real bills, Terminal-Bench), engine rigor documentation, and single-binary packaging.
- StingyRoute beats Kompressor on routing and guardrails (budgets, per-client stop shaping, loop breakers), auto-mode safeguards conformance, multi-runtime detection, computer-use optimization, subscription passthrough, and Windows-first Node install.
- StingyRoute borrowed backward-only dedup from Kompressor's DESIGN.md (Workload J). Expect Kompressor's authors or users to recognize the overlap if both are public. Differentiate on the gateway/guardrail layer, not on dedup.

### 3.2 Caveman (largest mindshare in "save tokens")

URL: https://github.com/JuliusBrussee/caveman

**What it does well**
- Massive distribution: 128.9k stars, cited by Adobe Research, A/B tested by JetBrains, Primeagen video, #1 on HN historically.
- Grew from a terse-output skill into six parts: Say less, Read less, Auto (model and effort per ask), Blocks (code mode scripts), waste fixes including keep-warm, and compressed browsing.
- One-command install (npx @caveman-ai/cli), finds agents and logins, 30+ agents, works with Claude Pro/Max login.
- Benchmark presentation is comparatively honest: 32 tasks, 42.9% cheaper sessions, 16.3% fewer input tokens, explains that cost drops more than tokens because fresh tool output pays cache-write prices; keeps the -2.5% control row and 3 recovery calls in the total; labels n=1 per task.

**Weaknesses and complaints**
- Output-style savings are modest: JetBrains measured about 8.5% fewer output tokens with no quality loss (HN thread, 46 points).
- Issue #1318 (open): "Ultracave ignored on Opus 5.5 despite #929, hooks fire every turn".
- Install issues on PowerShell, OpenCode, Antigravity.
- Several "Read less" behaviors are exactly what StingyRoute's anti-pattern list warns about: trim-2 "reads your ask" (query-dependent selection), "Old output folds" rewrites old tool results when cache math says it pays, and "old thinking cleared" on Claude API keys. Caveman claims 0 cache busts, but these are the mechanisms most likely to be challenged.

**Head-to-head**
- Caveman beats StingyRoute on reach, install simplicity, output-side savings, and benchmark storytelling.
- StingyRoute is stricter about never mutating earlier turns and never touching thinking blocks, and it does not inject style prompts. StingyRoute also covers guardrails, budgets and auto-mode conformance that Caveman does not advertise.
- Do not compete with Caveman on "say less". Compete on "never breaks your cache, your auto mode, or your budget".

### 3.3 Headroom

URL: https://github.com/headroomlabs-ai/headroom

**What it does well**
- Library, proxy (default port 8787, same as StingyRoute), wrap for 16+ agents, MCP server, reversible compression (CCR), cross-agent memory.
- Live-zone compression: only new bytes are compressed, frozen prefix stays byte-identical.
- Proof table with reproducible seeded benchmark; labels output savings as estimated and offers a holdout for measured numbers.
- Independent benchmark (issue #645, June 2026) said Headroom was the only product of three whose meter matched the provider's bill, with about 10.2% on-wire saving, close to Headroom's own published production fleet median of 4.8%.

**Complaints**
- Issue #327 (Apr 2026): "Big drop in cache hitrate?" after a Rust port; users saw 0% savings for long stretches.
- Issue #4213 (Oct 2026): cache mode loses prefix-tracker lineage when the previous request ended in a one-shot user message, so earlier transformed tool results get forwarded as originals and the provider rewrites the cache.
- Issue #84: unclear how to run it with Claude Pro/Max subscriptions.
- Kompressor's Terminal-Bench run measured Headroom at -8.2% cost (default) and -11.6% (aggressive) vs Kompressor -22.7%.

**Head-to-head**
- Headroom beats StingyRoute on ecosystem integrations (LangChain, Vercel AI SDK, LiteLLM), language coverage, and community.
- Headroom's ML compressors and image compression are more aggressive but have had cache regressions. StingyRoute's deterministic, backward-only approach is easier to prove safe.
- Note the port clash: Headroom's proxy defaults to 8787, and 9router's docs point Headroom at localhost:8787. stingyroute doctor should detect a Headroom proxy on the port.

### 3.4 RTK (Rust Token Killer)

URL: https://github.com/rtk-ai/rtk

**What it does well**
- 91.2k stars, brew/winget/install script, 100+ command filters, 18 agents, rtk gain analytics, recall to recover full output.
- Filters output before it enters the conversation, so it does not rewrite history.
- Honest README note that cutting command output is not cutting the bill.

**Complaints and evidence**
- Quesma (Sep 11, 2026, https://quesma.com/blog/does-rtk-make-ai-coding-cheaper/): on Terminal-Bench 2.1, Fable savings came almost entirely from one task; DeepSeek task cost rose about 17%; rtk gain credited 120.5M tokens saved for head -1 reads; a rewrite loop caused 339 consecutive errors.
- Issue #1313 (open): request for lossless-only mode because lossy truncation silently hides data (for example git status capped at 15 files).
- Issue #1282: silent output corruption when stdout is piped.
- Issue #4627 (open, Oct 17, 2026): in Claude Code auto mode, each Bash call the hook rewrites loses the server-side review and triggers a separate local classifier request, measured at 14.7% of one day's bill.

**Head-to-head**
- RTK beats StingyRoute on command coverage, packaging and adoption.
- StingyRoute's hook-time CLI filters (Workload F) cover a smaller set (git, grep/rg, ls/tree/find, linters). But StingyRoute deliberately does not rewrite commands with updatedInput, which avoids the auto-mode extra classifier cost. That is worth stating publicly with a test.
- RTK and StingyRoute can coexist: RTK filters at the shell, StingyRoute at the wire and policy layer.

### 3.5 9router and OmniRoute (free-tier routers with token savers)

URLs: https://github.com/decolua/9router and https://github.com/cheaper-inference/OmniRoute

**What they do well**
- Huge reach (33.7k and 96.6k stars), dashboards, quota tracking, many providers, one-command setup for many CLIs.
- Built-in RTK-style tool_result filters at proxy level; OmniRoute lists 13 compression engines.
- OmniRoute has cache-optimized routing and session stickiness options.

**Weaknesses**
- Their value proposition leans on free tiers and subscription fallbacks that providers keep changing: 9router issues #4983, #5368, #4837 (Oct to Nov 2026) are about OpenCode Zen/Free returning 403/429 after policy changes.
- 9router historically round-robins accounts; session stickiness for fallback/round-robin landed only in Oct 2026 (#5316).
- 9router injects Caveman and Ponytail prompts into the system prompt, which StingyRoute treats as an anti-pattern when changed mid-session and which the user rejects as prompt slop.
- OmniRoute advertises "TLS stealth" with JA3/JA4 fingerprint impersonation, and both projects sit close to subscription and free-tier arbitrage. That is the reputational neighborhood to avoid.
- 9router has 3,149 open issues; CCR has 1,200.

**Head-to-head**
- They beat StingyRoute massively on provider count, free-tier discovery and community.
- StingyRoute beats them on cache discipline, auto-mode conformance, per-client stop shaping and not injecting prompts.

### 3.6 claude-code-router, CLIProxyAPI, opencodex, sub2api (subscription and provider routers)

- **claude-code-router** (38.7k): desktop control plane for many agents and providers, credential pools with 60 s cooldowns (StingyRoute's Workload J pool was modeled on it), fallbacks, logs. Complaints are mostly setup/model errors (issues #542, #527, #1237). Not focused on token reduction.
- **CLIProxyAPI** (61.3k, near-daily releases): turns Claude Code, Codex, Antigravity and Grok logins into APIs, multi-account round-robin. Issue #2211 documents Claude Code subscription bans. Ecosystem of dashboards and trays.
- **opencodex** (19.2k): any model behind Codex/Claude Code, ChatGPT account pool with thread affinity; README disclaimer says Anthropic may suspend accounts that route through third-party proxies.
- **sub2api** (48.2k) and **claude-relay-service** (12.9k): subscription quota distribution with user API keys, billing and payments; both READMEs carry explicit ToS risk warnings.

**Head-to-head**: these win on account management and provider bridging. They are not savings engines and carry the highest ToS exposure. StingyRoute should not be compared to them as "subscription sharing"; it should be framed as a local optimizer in front of the user's own client.

### 3.7 context-mode and lean-ctx (keep output out of context)

- **context-mode** (44.6k, ELv2): runs work in a sandbox, indexes full output in SQLite FTS5, returns small replies; claims median 99.4% of output bytes kept out of context on rows of 10 KB or more. Changes behavior at tool time, so it sidesteps wire-level cache issues, but it depends on the agent choosing its tools. Windows install issues (#15, #156) and a slow compaction snapshot (#1457).
- **lean-ctx** (4.1k): selective reads, re-read references, hooks, optional proxy; explicitly sends Claude Pro/Max traffic directly to Anthropic instead of proxying it; publishes no general savings percentage.

**Head-to-head**: context-mode can remove far more bytes than any wire compressor because the output never enters context. StingyRoute's blob spill + read_blob is the wire-level analogue but smaller in scope. Position StingyRoute as complementary.

### 3.8 cost-xray (observability competitor to the dashboard)

URL: https://github.com/tigerless-labs/cost-xray

- Captures Claude Code and Codex wire traffic without changing behavior, attributes cost per source down to a single tool call, splits fresh/cache-read/cache-write/output, shows context-window occupancy.
- Beats StingyRoute's dashboard on attribution depth. StingyRoute's dashboard adds savings, prefix tax, per-agent totals and config editing, but if cost attribution is a selling point, cost-xray is the bar.

### 3.9 LLM gateways (LiteLLM, Bifrost, Portkey, Helicone, OpenRouter, Vercel, Cloudflare)

- **LiteLLM**: complexity router with optional cache_aware_routing, session_affinity, user_turn classification; Claude subscription provider and lite claude --subscription. Enterprise-grade budgets and keys. Not cache-safe compression.
- **Bifrost**: semantic caching and budgets; semantic response caching is unsafe for agent turns.
- **Portkey** and **Helicone**: acquired in 2026; release cadence slowed (Portkey last release Jan 2026, Helicone Aug 2025).
- **OpenRouter**: provider sticky routing for prompt caching, session_id support.
- **Vercel AI Gateway / Cloudflare AI Gateway**: hosted, budgets, logging, caching; no coding-agent-specific cache-safe optimization.

**Head-to-head**: gateways win for teams, auth, and central policy. StingyRoute wins for a single developer who wants local, cache-aware savings and agent-specific behavior.

### 3.10 Built-in runtime features that eat into StingyRoute

- **Claude Code**: auto-compact with configurable window (/autocompact, near 400K default on current 1M models), idle compaction, MCP tool search enabled by default when MCP tools exceed 10% of context, /effort levels (changing effort keeps the cache on newer models), /usage prompt-cache statistics (hit share, misses, expected rebuilds, warm/cold), usage attribution by skills, subagents, plugins and MCP servers, and recommendations. Anthropic API: server-side compaction (compact-2026-09-04) and context editing (clear_tool_uses_20250919, clear_thinking_20251015).
- **OpenCode**: automatic compaction keeping about 15k recent tokens, native compaction on OpenAI Responses, optional session warming (off by default), cache policy placing Anthropic-style breakpoints.
- **Codex CLI**: auto compact; prompt_cache_key propagation.
- **Gemini CLI**: context compression (/compress, PreCompress hook); token caching only for API key and Vertex users, not OAuth.
- **Consequence**: savings from "history is too long" shrink over time. Durable value moves to things runtimes do not do: cross-runtime budgets and stop shaping, runaway and visual loop breaking, screenshot/DOM duplication, cache-bust diagnosis, and safe side-lane offload.

---

## 4. Where Competitors Beat StingyRoute Today

1. **Benchmark credibility.** Kompressor (real bills on Terminal-Bench 2.1), Caveman (32-task session cost with controls and confidence intervals), Headroom (seeded reproducible table, labeled estimates). StingyRoute has a 6/6 DeepSeek eval on main and a fixture replay (27.5% input cost savings). Neither is a live, bill-based, multi-task A/B with solve rates.
2. **Honest savings accounting.** Kompressor reports net savings after retrieval and warns about double counting across turns. StingyRoute's Shadow Bill uses a synthetic $0.50/$2.00 baseline, which critics will call inflated.
3. **Distribution and mindshare.** Zero stars, private repo. Competitors have package managers (brew, winget, npx, pip/uv), desktop apps (CCR, opencodex), Discords.
4. **CLI/tool-output filter breadth.** RTK covers 100+ commands across many ecosystems; StingyRoute's hook filters cover a handful.
5. **Keeping large outputs out of context entirely.** context-mode's sandbox and index approach removes more bytes than wire trimming.
6. **Compression depth.** Headroom and Kompressor have content-type compressors (JSON sampling, log template folding, AST-aware code handling). StingyRoute's trimming is narrower.
7. **Cost attribution depth.** cost-xray attributes down to a single tool call with cache split.
8. **Provider coverage and free-tier discovery.** 9router and OmniRoute.
9. **Single-binary speed and footprint.** Rust/Go tools (RTK, Kompressor, Caveman, lean-ctx) start fast and need no Node runtime. Minor for a local proxy, but a common HN talking point.
10. **Output-token reduction.** Caveman and Headroom address output tokens; StingyRoute only tracks output waste. This is acceptable given the no-prompt-rewriting rule, but it is a gap in total bill impact because output is priced higher than input.
11. **Native Gemini and other runtime support is new (Wave 3)** and not yet smoke-tested live across runtimes (the runtimes research lists open smoke-test questions).

---

## 5. Where StingyRoute Genuinely Wins

These are defensible only if backed by tests and shown publicly.

1. **Auto-mode gateway conformance.** Byte-identical forwarding of anthropic-beta (including dangerous-tool-use-2026-09-03), safeguards, safeguard_results, tool_use IDs, stop_reason casing, error bodies, x-should-retry, retry-after and SSE pings; safeguards and fallback_check requests never offloaded, deduplicated or sent to another provider. Bench fixtures assert byte-identical safeguards passthrough. None of the compression competitors advertise this. From Feb 16, 2027, Claude Code v2.1.345+ stops sending its own classifier requests, so a gateway that drops these fields breaks auto mode.
2. **No Bash command rewriting in hooks.** StingyRoute's hook notes state PreToolUse only denies loops and never uses updatedInput, including in auto mode. This avoids the extra classifier requests documented in RTK issue #4627.
3. **Per-client stop shaping.** Budget, loop and visual-loop stops answer in the shape each client treats as terminal: 429 + x-should-retry: false for Claude Code and OpenCode, Google "limit: 0" or 400 for Gemini CLI, non-retryable 4xx for Cline and OpenClaw, never 529. Generic gateways usually return plain 429s that clients retry up to 10 times.
4. **Computer-use and browser loops.** Arrival-time unchanged-screenshot dedup, cold-boundary-only old screenshot pruning, deterministic DOM/accessibility boilerplate filtering with read_blob recovery, identical-frame loop breaker. No major competitor advertises this combination.
5. **Prefix-cache-safe rules enforced as policy.** Backward-only dedup, no mid-session mutation of earlier messages, tools, system, thinking or images, session-pinned credential pools that never move warm sessions, lane-pinned subagent models, no overwriting client prompt_cache_key or session_id. Others share parts of this; StingyRoute combines it with guardrails.
6. **Multi-runtime session and lane awareness.** OpenCode V2, Goose, Pi, Cline, OpenClaw, Gemini CLI detection; idle-gap scheduled-wake labeling; turn-1 OpenRouter session_id mapping.
7. **Local and private.** Zero npm dependencies, loopback by default, Origin checks, no telemetry, no cloud account. Several competitors push cloud sync, hosted gateways or accounts (9router cloud sync, Caveman Auto needs an account, context-mode Gateway).
8. **Spend guardrails for unattended agents.** Daily paid budget cap, per-agent and per-session budgets, runaway loop and compaction-livelock breakers, subscription pace warnings.
9. **Cache debugging.** Cache Bust X-Ray and Turn-0 Prefix Tax views explain why a cache missed, which pairs well with savings claims.

Honest caveat: each item is a feature advantage, not a proven market advantage. Without public proof and distribution, none of it matters to users who never find the repo.

---

## 6. Public-Launch and Positioning Playbook (Before Flipping Public)

### 6.1 Framing

**Use:**
- "Local spend control and cache debugger for coding agents."
- "Cuts wasted agent tokens without breaking prompt caches or Claude Code auto mode."
- "Works with Claude Code, Codex, OpenCode, Gemini CLI, Cline, OpenClaw, Goose and Pi, on your own API keys or providers."
- "Budgets, loop breakers and per-agent stop behavior for unattended agents."

**Avoid:**
- Leading with "Claude Pro/Max" or "ChatGPT Plus/Pro" subscription savings. Put subscription passthrough in an advanced section, described as: optional, off by default, loopback only, forwards your own Claude Code or Codex login unchanged to Anthropic or OpenAI, never stores it, never shares it, never pools accounts.
- "Use your subscription in any tool", "unlimited", "free Claude", "bypass limits".
- Any client fingerprint imitation or header spoofing (ccproxy-style "compliance shaping", OmniRoute-style TLS stealth).
- Headline percentages from token counters ("90% fewer tokens"). Say what was measured: input cost, total bill, or fixture replay.
- Em dashes in README and docs (user preference, and a common AI-writing tell).

### 6.2 What to prove so HN/Reddit does not call it "another cache-busting wrapper"

1. **Cache integrity proof.** Publish a table from npm run bench: per fixture, cache-read and cache-write tokens with and without StingyRoute, plus a count of prefix changes (target: 0 unexpected). Include the safeguards passthrough fixtures showing byte-identical forwarding.
2. **Bill-based numbers, or clearly labeled fixture numbers.** Best: run a small live A/B on real tasks (for example 10 to 20 Terminal-Bench 2.1 tasks, same model, several attempts each) and report provider-billed cost and solve rate. If that is too expensive, label the 27.5% as "fixture replay, input cost, not a live bill".
3. **Net savings.** Subtract retrieval tokens (read_blob) and keep-warm ping cost, like Kompressor's saved_net. Do not price savings at the Shadow Bill baseline in public claims; use the model's real list prices including cache read/write rates.
4. **Turn counts.** Report turns per task. Quesma showed extra turns can erase compression savings.
5. **Quality.** Report task success with and without StingyRoute.
6. **Auto-mode check.** Show that auto mode still gets server-side review through StingyRoute, and that hooks do not rewrite Bash commands.
7. **Comparison, fairly.** If comparing to Headroom, RTK or Kompressor, use the same tasks and model and publish raw data.

### 6.3 Pre-public checklist

- [ ] Merge feat/phase-2-wave3 to main (local main moved to a63b0bd during Wave 3 integration; confirm what is on main before publishing).
- [ ] Final Phase 2 audit passed: npm test and npm run bench green.
- [ ] README rewritten: lead with API keys/BYOK and cache safety; subscription passthrough moved to advanced with the wording in 6.1; remove or relabel the "46% fewer tokens / 48% lower cost" claim.
- [ ] Add a short "How we measure savings" section: real prices, net of retrieval and keep-warm, fixture vs live.
- [ ] Add a "Compatibility and safety" section: auto-mode safeguards passthrough, no command rewriting, per-client stop shaping, byte-identical safeguards fixtures.
- [ ] Add a terms note: users are responsible for complying with provider terms; StingyRoute does not share, pool or resell accounts; link Anthropic's gateway docs that describe base-URL passthrough.
- [ ] Check git history before flipping public: no tokens, .env files, personal paths or private prompts in any commit. History becomes public with the repo.
- [ ] Check LICENSE, package metadata, and that the bundled skill is only an install/setup helper (it is, on main), not coding-style injection.
- [ ] Port conflict: detect Headroom or another proxy on 8787 and print a clear message.
- [ ] Windows, macOS, Linux smoke tests on Node 20, 22, 24.
- [ ] Live smoke tests for OpenCode V2, Gemini CLI native routes, Cline, OpenClaw (the runtime research lists open questions).
- [ ] Decide install story: npm package or install script, since competitors offer one-liners.
- [ ] Prepare answers for predictable questions: "Does it break the cache?", "Does it break auto mode?", "Is subscription proxying allowed?", "Show the bill.", "Why not just use RTK/Headroom/Caveman?"
- [ ] Docs site: https://orhodev.github.io/stingyroute/ currently returns 404; publish it together with the repo or remove the link.

### 6.4 Suggested one-paragraph README opener (draft)

"StingyRoute is a local proxy that sits between your coding agent and the model providers you already use. It trims and deduplicates repeated tool output without changing anything the provider has already cached, keeps Claude Code auto-mode checks intact, and stops runaway or looping agents with errors each client treats as final. It shows where your tokens and cache misses go on a local dashboard. It runs on your machine, has no npm dependencies, and sends nothing to us."

---

## 7. Source List

StingyRoute:
- /workspace/sr-docs/ROADMAP_AND_WORKLOADS.md, /workspace/stingyroute_roadmap.md
- /workspace/stingyroute_agent_gateway_research.md, /workspace/stingyroute_agent_runtimes_research.md
- https://github.com/OrhoDev/stingyroute (private; README and src/hook.js read via GitHub API)

Competitors (READMEs, releases, issues via GitHub API, Dec 26, 2026):
- https://github.com/JuliusBrussee/caveman
- https://github.com/rtk-ai/rtk and issues #1313, #1282, #4627
- https://github.com/headroomlabs-ai/headroom and issues #327, #645, #84, #4213
- https://github.com/hystax/optscale-kompressor and issues #54, #11, #57
- https://github.com/decolua/9router and issue #5316
- https://github.com/cheaper-inference/OmniRoute
- https://github.com/musistudio/claude-code-router
- https://github.com/router-for-me/CLIProxyAPI and issue #2211
- https://github.com/Wei-Shaw/sub2api, https://github.com/Wei-Shaw/claude-relay-service
- https://github.com/lidge-jun/opencodex
- https://github.com/mksglu/context-mode
- https://github.com/yvgude/lean-ctx
- https://github.com/tigerless-labs/cost-xray
- https://github.com/BerriAI/litellm (complexity router README, claude_subscription.py, issue #60097)
- https://github.com/maximhq/bifrost, https://github.com/Portkey-AI/gateway, https://github.com/Helicone/helicone
- https://github.com/atlassian-labs/mcp-compressor, https://github.com/Paritok-official/paritok-4b-v1, https://github.com/ojuschugh1/sqz
- https://github.com/KarpelesLab/teamclaude, https://github.com/badrisnarayanan/antigravity-claude-proxy, https://github.com/rynfar/meridian, https://github.com/kaitranntt/ccs

Policy and provider docs:
- https://www.anthropic.com/legal/aup (effective Dec 8, 2026)
- https://code.claude.com/docs/en/legal-and-compliance
- https://code.claude.com/docs/en/llm-gateway
- https://www.theregister.com/software/2026/02/20/anthropic-clarifies-ban-on-third-party-tool-access-to-claude/5014546
- https://awesomeagents.ai/news/claude-code-oauth-policy-third-party-crackdown/
- https://qcode.cc/en/claude-pro-max-oauth-third-party-harness-ban-policy (third-party guide, used only for timeline pointers)
- https://openai.com/policies/sign-in-with-chatgpt-terms/
- https://platform.claude.com/docs/en/build-with-claude/compaction.md
- https://docs.claude.com/en/docs/build-with-claude/context-editing
- https://vercel.com/docs/ai-gateway/pricing
- https://developers.cloudflare.com/ai-gateway/reference/pricing/
- https://openrouter.ai/docs/guides/features/prompt-caching

Benchmarks and discussions:
- https://quesma.com/blog/does-rtk-make-ai-coding-cheaper/ and HN thread https://news.ycombinator.com/item?id=49656471
- https://blog.jetbrains.com/ai/2026/07/speak-to-ai-agents-like-cavemen-tosave-tokens/ and HN thread https://news.ycombinator.com/item?id=49080605
- https://news.ycombinator.com/item?id=47148025 (Show HN: Context Mode)
- Claude Code costs docs (local copy /workspace/sr-agent-research/cc-costs.md) and changelog (/workspace/sr-agent-research/cc-changelog.md)
- OpenCode compaction and warming docs (local copies in /workspace/sr-runtimes-research/oc)
