# StingyRoute Phase 3: Infra-Level Ways to Cheapen Agentic Coding

> Research date: December 26, 2026. Primary sources are linked inline. Every price and multiplier below was read from the linked page on that date. Where a number is my own arithmetic on those prices, it says so.
> Audience: coding agents (Claude Code, Sonnet, Opus) implementing Phase 3. Read Section 0 first so you do not rebuild Phase 1 or Phase 2 work.
> Scope rule: strictly infra. No prompt-rewriting, no coding-style or terse-output skills, no injected instructions that change how the model writes code.

---

## 0. What is already built (do not re-propose)

Sources: /workspace/sr-docs/ROADMAP_AND_WORKLOADS.md, /workspace/stingyroute_agent_gateway_research.md, /workspace/stingyroute_agent_runtimes_research.md.

| Phase | Workload | Already shipped |
| --- | --- | --- |
| Pre-Phase 1 | A | Deterministic content-aware trimNativeText (test logs, build/install noise, repetitive JSON arrays) |
| Pre-Phase 1 | B | Anthropic cache keep-warm and adaptive 1h TTL (default off, subagent-safe timers, daily budget enforced) |
| Pre-Phase 1 | | Cross-provider cache boosters, OpenAI prompt_cache_key injection, Turn-0 Prefix Tax view, per-session and subagent leaderboard, compaction-livelock breaker, daily caps |
| Phase 1 | D | Tool-search passthrough check (defer_loading, tool_reference, tool-search beta) |
| Phase 2 W1 | E | User-turn model affinity, warm-cache break-even check, stall escalation |
| Phase 2 W1 | F | Hook-time CLI filters (git, grep/rg, ls/tree/find, linters/typecheckers) and unchanged file re-read references |
| Phase 2 W1 | ET-Lite | Cold-turn session ledger (opt-in) and output-token waste tracking |
| Phase 2 W2 | A2 | Auto-mode conformance, native-only route for safeguards and fallback_check, per-agent and per-session budgets, loop breakers, dashboard thinking / tool call / prose output split |
| Phase 2 W2 | H | stingyroute mcp read_blob with line, JSON path and match modes, spill marker format |
| Phase 2 W2 | I | Opt-in auxiliary and explorer side-lane offload (API-key traffic), opt-in side-lane effort and output caps (src/lane-caps.js) |
| Phase 2 W2 | G | Opt-in cheap-model digests for large file reads and fetched pages at hook time |
| Phase 2 W3 | J | Session-pinned credential pools, Anthropic system-prompt split caching, backward-only cross-message line dedup, npm run bench corpus replay |
| Phase 2 W3 | K | Unchanged-screenshot dedup on arrival, cold-boundary screenshot pruning, DOM / accessibility-tree filtering, visual loop breaker |
| Phase 2 W3 | L | Multi-runtime header detection, per-client stop shaping, native Gemini inbound routes, doctor checks, idle-gap scheduled-wake detection, OpenRouter session_id mapping |

Also already recorded as anti-patterns (Section 5 of the roadmap): per-turn model switching, unpinned round-robin, rewriting stale reads while warm, stripping thinking blocks or changing thinking/effort mid-session, mutating images, dynamic tool pruning, relevance-scored compression, eliding function bodies, compressing diffs, semantic response caching, terse-output prompts mid-session, text-to-image context, SDK fingerprint imitation, and the 12 agent-gateway anti-patterns.

Phase 3 must be new relative to that table. Where a Phase 3 item extends an existing module, it says which one.

---

## 1. Blunt cost breakdown of 2026 agentic coding

### 1.1 Current list prices (USD per million tokens)

Anthropic, https://platform.claude.com/docs/en/about-claude/pricing

| Model | Input | Output | 5m write | 1h write | Cache read |
| --- | --- | --- | --- | --- | --- |
| Claude Fable 5.2 | 8 | 40 | 10 | 16 | 0.20 (0.025x) |
| Claude Opus 5.6 | 4 | 20 | 5 | 8 | 0.20 (0.05x) |
| Claude Sonnet 5.6 | 2 | 10 | 2.50 | 4 | 0.10 (0.05x) |
| Claude Haiku 5.5 (prompt up to 100k) | 0.10 | 0.50 | 0.125 | 0.20 | 0.01 |
| Claude Haiku 5.5 (prompt over 100k) | 0.50 | 2.50 | 0.625 | 1 | 0.05 |
| Claude Sonnet 4.6 | 3 | 15 | 3.75 | 6 | 0.30 |

Output is 5x base input on every one of these rows. Cache reads are 0.1x on older models and 0.05x or 0.025x on the newest, so one output token costs 50x to 200x one cached input token. Source for the multipliers: https://platform.claude.com/docs/en/build-with-claude/prompt-caching

OpenAI, https://developers.openai.com/api/docs/pricing (Standard tier, short context)

| Model | Input | Output | Cached input | 30m write | 12h write |
| --- | --- | --- | --- | --- | --- |
| gpt-6.3-astra | 8 | 40 | 0.40 | 10 | 20 |
| gpt-6.2-sol | 2 | 10 | 0.10 | 2.50 | 5 |
| gpt-6.1-terra | 1 | 5 | 0.05 | 1.25 | 2.50 |
| gpt-6-luna | 0.10 | 0.50 | 0.01 | 0.125 | 0.25 |

OpenAI long-context cliff: above 272,000 input tokens (cached input included) the Long rates apply to all input and output tokens of that request. For gpt-6.2-sol that is input 2 to 4 and output 10 to 15.

Gemini, https://ai.google.dev/gemini-api/docs/pricing (Standard)

| Model | Input | Output (includes thinking) | Cached input |
| --- | --- | --- | --- |
| gemini-4-carbon | 4.00 | 20.00 | 0.20 |
| gemini-4-neon | 3.00 | 15.00 | 0.15 |
| gemini-helium | 1.50 | 7.50 | 0.075 |
| gemini-4-hydrogen | 1.50 | 7.50 | 0.075 |

### 1.2 Where the money actually goes

The official Claude Code /usage example is the cleanest public breakdown (https://code.claude.com/docs/en/costs):

~~~
claude-sonnet-4-6:  1.2k input, 5.3k output, 940.0k cache read, 50.0k cache write ($0.55)
Total duration (wall): 6h 33m 10s
~~~

Recomputed at Sonnet 4.6 list prices (my arithmetic):

| Bucket | Tokens | Cost | Share |
| --- | --- | --- | --- |
| Uncached input | 1.2k | $0.0036 | 0.7% |
| Output (thinking + tool calls + prose) | 5.3k | $0.0795 | 14.4% |
| Cache reads | 940.0k | $0.282 | 51.0% |
| Cache writes | 50.0k | $0.1875 | 33.9% |

Honest reading:

1. In long, cached sessions, cache reads plus cache writes are most of the bill (about 85% in this example). Output was about 14%. The user's point that output tokens are 3x to 5x more expensive per token is correct (5x base input, and 50x to 200x a cache read), but per-token price is not the same as share of spend. Relace reports the same shift from its own product traces: "output tokens don't dominate spend anymore", because early tokens are re-read from cache hundreds of times and idle gaps trigger full cache rewrites (https://relace.ai/blog/compact).
2. Output still dominates in short sessions, in high-effort or max-effort runs, in sessions with many subagents that each start cold, and in whole-file rewrites. Output is also linear in turns while cache reads grow quadratically with turns (Relace derives C = Theta(n^2) p_read + Theta(n) (p_write + p_out)). So output share shrinks as sessions get longer.
3. Every output token is also written to the cache and re-read on later turns. Relace notes that on Fable 5 an output token effectively costs $50 + $12.50 = $62.50 per MTok once its cache write is counted. Cutting output therefore saves more than the output line alone.
4. Cache rewrites after idle gaps are the single most expensive avoidable event. Relace: an 800k-token conversation on Fable 5 costs about $10 for one cache miss. Claude Code's own docs list cache misses after breaks and long context as the main usage drivers it recommends fixing (https://code.claude.com/docs/en/costs).
5. Failed retries and retry storms multiply everything. Already handled by Agent Guard (A2) and per-client stop shaping (L).

CliffCompaction's token census on Terminal-Bench 2.0 with GLM 5.1: tool results are 56.0% of context tokens and tool calls 28.0%, together 84% (https://arxiv.org/html/2609.26779, Section 2.2). That is the input side: tool output is the bulk of what gets cached and re-read.

Consequence for Phase 3: the highest-ROI infra work is (a) avoiding cache rewrites, (b) shrinking tool results on arrival so every later cache read is smaller, and (c) measuring and selectively lowering output/thinking on lanes where quality holds. Generic "compress the prompt" tools attack the smallest bucket (uncached input) and often damage the largest (cache).

Subscription caveat: on Claude Pro/Max the user pays a flat plan, so "dollar savings" on subscription traffic are really quota savings. Dollar math below applies to API-key traffic. Quota savings still matter because overflow goes to usage credits, where Claude Code drops the main conversation to the 5-minute TTL (https://code.claude.com/docs/en/prompt-caching).

---

## 2. MCP and tool-schema bloat

### 2.1 Anthropic tool search

Source: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool

- A typical multiserver setup (GitHub, Slack, Sentry, Grafana, Splunk) "can consume ~55k tokens in definitions". Tool search "typically reduces this by over 85 percent", loading only the 3 to 5 tools needed.
- Variants: tool_search_tool_regex_20251119 and tool_search_tool_bm25_20251119. Available on Claude 4.5 and later.
- Mechanics: every tool definition is still sent in full in the tools array on every request. defer_loading: true only controls what enters the model's context. The API excludes deferred tools from the system-prompt prefix and expands discovered tools inline as tool_reference blocks.
- At least one tool must stay non-deferred. Never defer the tool search tool itself.
- A deferred tool cannot carry cache_control (400). Put the breakpoint on a non-deferred tool.
- Maximum 10,000 deferred tools per request. Default 5 results per search, limit 1 to 10,000.
- Deferred tools are not in the prefix, so discovery preserves prompt caching: https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- Tool search is not separately metered; loaded definitions count as input tokens.

Claude Code: tool search is on by default and MCP tools are deferred. Behind ANTHROPIC_BASE_URL the gateway must forward defer_loading, tool_reference and the anthropic-beta header. On v2.1.305+ a 400 or 422 makes Claude Code silently retry without tool search, loading MCP tools upfront (https://code.claude.com/docs/en/mcp, "Tool search through an LLM gateway"). With deferred tools, Claude Code keeps the first request's tool list for the whole conversation, so MCP servers connecting mid-session do not disturb the cache (https://code.claude.com/docs/en/prompt-caching).

### 2.2 OpenAI tool search

Source: https://developers.openai.com/api/docs/guides/tools-tool-search

- Responses API, gpt-5.4 and later. Add {"type": "tool_search"} and mark functions or MCP server definitions with defer_loading: true.
- Designed to preserve cache: discovered tools "are injected at the end of the context window".
- Hosted tool search returns tool_search_call and tool_search_output items. Client-executed tool search lets the app answer the tool_search_call.
- For an individual deferred function the model still sees name and description, so deferral mostly saves the parameter schema. Namespaces and MCP servers hide the inner functions entirely. Recommended namespace size: fewer than 10 functions.
- Codex CLI defers all effective MCP tools behind tool_search by default when the model and provider support it (merged June 22, 2026): https://github.com/openai/codex/pull/29486

### 2.3 Gemini tool retrieval

Source: https://ai.google.dev/gemini-api/docs/caching

- Gemini 4 supports defer_loading: true with {"type": "tool_search"}. Deferred tools emit only name and short_description in the prefix, sorted alphabetically by name, so their array order does not matter. Retrieved schemas are appended inline as tool_search_call and tool_search_result steps.
- Mutating or reordering non-deferred tools invalidates tools, system_instruction and all turns.

### 2.4 What a proxy can and cannot do

Cannot:

- Remove deferred tool definitions from the request. Anthropic needs them server-side to search and to expand tool_reference blocks. Dropping them breaks discovery.
- Prune, reorder, or shorten tool descriptions mid-session. Changing tool definitions invalidates the entire cache (tools, system, messages), and on models with preserved thinking it can cause a 400 when thinking blocks are sent back.
- Add its own retrieval tools when tool search is off, because each one loads upfront.

Can:

1. Verify passthrough (already Phase 1 D). Extend it: count requests where defer_loading disappeared between client and upstream, and flag sessions where Claude Code fell back to upfront loading.
2. Turn-0 diagnosis (extends the existing Turn-0 Prefix Tax view): per MCP server, estimate schema tokens, show whether each server's tools are deferred, and show the cost of the upfront portion on every turn. This is advisory. It tells the user which servers to disable or mark deferred; it changes nothing in the request.
3. Turn-1-only stable slimming (listed as lower priority in Workload J, not confirmed shipped): if ever built, it must be decided on the first request of a session and applied identically on every later turn. Low value when tool search is active, because deferred schemas are not in the prefix.
4. stingyroute mcp: keep exactly one tool (read_blob) and do not set anthropic/alwaysLoad. Already the design.

Verdict: MCP schema bloat is largely solved by the clients themselves in late 2026 (Claude Code default, Codex default). The remaining proxy value is detection and reporting, not mutation. Low new savings, small effort. Do not build a tool pruner.

---

## 3. 2026 provider caching, TTL and context management

### 3.1 Anthropic TTL math

Sources: https://platform.claude.com/docs/en/build-with-claude/prompt-caching and the pricing page.

- 5-minute write 1.25x, 1-hour write 2x, read 0.1x / 0.05x / 0.025x by model. "The 5-minute cache saves money after one read, and the 1-hour cache after two."
- TTL is measured from the start of the request that writes or reads the entry; a hit refreshes it.
- "If you use a prompt at a regular cadence (for example, a system prompt that you send more often than every 5 minutes), continue to use the 5-minute cache, because it keeps refreshing at no additional charge."
- 1h is best "when you have prompts that are likely used less frequently than every 5 minutes, but more frequently than every hour", explicitly including "when an agentic side-agent takes longer than 5 minutes" and chats where the user may not respond within 5 minutes.
- Mixing: longer TTL entries must appear before shorter ones. "A request that reads an entry cached with a 5-minute TTL restarts its 5-minute lifetime, even if the request now sets ttl: 1h." So a proxy cannot upgrade an existing 5m entry to 1h by changing the marker on a later hit; the upgrade only takes effect for tokens written on that request or after expiry.
- Server-tool automatic breakpoints always use the 5-minute TTL regardless of your markers.
- Claude Code defaults: subscription main conversation 1h; API key, cloud, usage credits, and all subagents/workflows/forks/compaction 5m. Controls: promptCacheTtl, subagentPromptCacheTtl, CLAUDE_CODE_PROMPT_CACHE_TTL, CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, FORCE_PROMPT_CACHING_5M. Through a gateway, part of the 1h request travels in anthropic-beta, which must be forwarded (https://code.claude.com/docs/en/prompt-caching).

Break-even arithmetic (per token of prefix, in units of base input price):

- Extra cost of writing a token at 1h instead of 5m: 2.00 - 1.25 = 0.75.
- Saving when a 5m entry would have expired and the 1h entry survives: rewrite avoided 1.25, minus the read that replaces it (0.10, 0.05 or 0.025) = 1.15, 1.20 or 1.225.
- So one avoided expiry pays back the 1h premium about 1.5 to 1.6 times over for that token. But the premium is paid on every token written, including the new suffix of every turn, while the saving only happens at gaps of 5 to 60 minutes.

Decision rule for a proxy (refines Workload B, does not replace it):

| Observed pattern for the lane | TTL |
| --- | --- |
| Turns arrive less than 5 minutes apart for the whole session (autonomous loops, subagents that finish fast) | 5m |
| Human-in-the-loop main conversation with gaps of 5 to 60 minutes that recur | 1h on the stable prefix; keep the growing tail at 5m if mixed TTLs are used (1h markers must come first) |
| Gaps longer than 60 minutes (overnight, next day) | Neither TTL helps. Do not pay 2x. Consider compaction at the cold boundary instead (see 6.2) |
| Subagent lanes | 5m unless the lane is known to pause more than 5 minutes (for example waiting on a long build) |
| Scheduled wakes | Use the wake interval: <= 5 min: 5m; 5 to 60 min: 1h; > 60 min: 5m and accept the rewrite, or compact |

Because the upgrade cannot extend an existing 5m entry, the TTL choice must be made on the write that creates or refreshes the entry after a cold start. Changing TTL markers changes billing, not content, but must be deterministic per lane so behavior is predictable. Measure with usage.cache_creation.ephemeral_5m_input_tokens and ephemeral_1h_input_tokens.

Keep-warm (Workload B) trades periodic read-priced pings for avoided rewrites. A ping costs r x prefix; a rewrite costs 1.25 x prefix. It only pays if the ping interval is under the TTL and the user returns. It is wasted money if the session is abandoned, so keep it bounded by idle time and daily budget (already the design).

### 3.2 Anthropic context management

Context editing, https://platform.claude.com/docs/en/build-with-claude/context-editing

- Beta header context-management-2025-06-27. Strategies: clear_tool_uses_20250919 and clear_thinking_20251015.
- clear_tool_uses defaults: trigger 100,000 input tokens, keep 3 tool uses, clear_at_least none, exclude_tools none, clear_tool_inputs false.
- "Tool result clearing: Invalidates cached prompt prefixes when content is cleared." Use clear_at_least so clearing only happens when it is worth the invalidation.
- Thinking clearing keeps the cache only while thinking blocks are kept.
- Server-side edits never invalidate thinking blocks on preserved-thinking models; client-side edits to earlier turns can invalidate thinking blocks in every later assistant turn.
- Anthropic says server-side compaction is the primary strategy for most long-running use cases.

Compaction, https://platform.claude.com/docs/en/build-with-claude/compaction and https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand

- On-demand compaction: beta compact-2026-09-04, top-level compaction: {"type": "summarize"}. Returns a signed compaction block that goes first in messages in place of the summarized turns. Options: keep recent turns, run in background, preserved thinking.
- Threshold compaction: context_management edit compact_20260112.
- The summarization call is billed like any other request and reported in usage.iterations. Sending the block back later adds no compaction cost.
- SDK client-side compaction_control is deprecated.

Proxy verdict: a proxy can pass these through untouched and report applied_edits on the dashboard. Injecting context_management or compaction on behalf of a client that does not understand the returned blocks is unsafe: the client replays its own history, and the proxy would have to rewrite every later request consistently, including signed thinking and compaction blocks. Leave injection to harnesses.

### 3.3 Anthropic long context, fast mode, batch

- Claude 4.6 and later (except Haiku 5.5) include the full 1M window at standard pricing. No 200k cliff anymore.
- Haiku 5.5 has a cliff at 100,000 prompt tokens, counting cache reads and writes. Above it every price is 5x. A Haiku 5.5 offload lane (Workload I) whose prompt exceeds 100k still stays cheaper than Sonnet 5.6 (input $0.50 vs $2, output $2.50 vs $10), but its advantage over other cheap offload targets shrinks by 5x. Phase 3 check: when a Haiku 5.5 lane prompt is over 100k, compare against the other configured cheap targets instead of assuming Haiku is cheapest.
- Fast mode: up to 2.5x output speed at 2x price (Opus 5.6 fast: $8 input, $40 output). Speed changes invalidate system and message caches. Never toggle speed in a proxy.
- Batch: 50% off input and output, results usually within 1 hour, expire after 24 hours. Not usable for interactive tool loops (already concluded in the gateway research).

### 3.4 OpenAI

Sources: https://developers.openai.com/api/docs/guides/prompt-caching, https://developers.openai.com/api/docs/pricing, https://developers.openai.com/api/docs/guides/flex-processing, https://developers.openai.com/api/docs/guides/conversation-state

- GPT-5.6 and later: minimum 1,024 tokens; implicit and explicit breakpoints; up to four cache writes per request.
- Responses API prompt_cache_options.ttl: "30m" default at 1.25x write, "12h" at 2.5x write. Per-breakpoint override prompt_cache_breakpoint.ttl. Reads same for both.
- Older models: prompt_cache_retention in_memory or 24h; 24h "typically keeps entries available for around 30 minutes and can retain them for up to 24 hours".
- "Upgrading valid 30-minute coverage to 12 hours charges a new 12-hour write for those tokens, without credit for the earlier write."
- 12h arithmetic: extra write cost 2.5 - 1.25 = 1.25; avoided rewrite saves 1.25 - 0.10 = 1.15. One avoided miss does not pay for upgrading the whole prefix. Only worth it for a stable shared prefix that is reused across several gaps of 30 minutes to 12 hours (for example a system prompt shared by many sessions), not for per-session history.
- previous_response_id: "all previous input tokens for responses in the chain are billed as input tokens". It saves bandwidth, not tokens. Responses stored 30 days by default.
- GPT-6.2 and later: top-level instructions are appended after input and billed uncached every request; reusable instructions belong in a developer message at the start of input.
- Service tiers: Fast mode (renamed from Priority processing on July 30, 2026) is 2x Standard. Flex is being wound down: "Flex is unavailable on GPT-6.2 Astra and GPT-6.2 Sol, and we won't be adding it to future models." Batch is 50% off. Background mode on GPT-6.x models: 30% below Standard for the 2-hour completion window and 40% below for the 8-hour window.
- Proxy verdict: do not move interactive agent turns to background or batch. A background discount could fit offline eval or digest jobs only, and StingyRoute digests (G) are latency-sensitive hook calls, so probably not worth it.

### 3.5 Gemini

Source: https://ai.google.dev/gemini-api/docs/caching

- Gemini 4: implicit caching only, minimum 4,096 input tokens, cached input 95% cheaper (0.05x).
- Starting January 12, 2027: cache writes on Gemini 4 cost 1.25x base input, default minimum 5-minute TTL for the read discount, opt-out of writes per request via cache_control. Batch keeps free implicit caching for now.
- Prefix order: thinking_level first, then tools, system_instruction, history. Changing thinking_level busts the whole cache.
- Every Gemini 4 request recomputes a trailing 2,050-token window unless the new turn adds at least 2,050 tokens.
- Stateless mode requires replaying thought and tool signatures unchanged (StingyRoute L already preserves thoughtSignature).
- Proxy verdict: never change thinking_level mid-lane. After January 12, 2027, one-shot helper calls that never repeat (titles, one-off classifications) can opt out of cache writes to avoid the 1.25x write; repeated lanes should not.

---

## 4. Output-token and thinking-token economics

### 4.1 Controls in 2026

Anthropic effort, https://platform.claude.com/docs/en/build-with-claude/effort

- output_config.effort: low, medium, high, xhigh, max. "Effort is a behavioral signal, not a strict token budget."
- Effort affects all output tokens including thinking, and "lower effort also means fewer and terser tool calls".
- Defaults: Opus 5.6, Sonnet 5.6, Haiku 5.5 default to medium; Fable 5.2 and older Opus default to high. Setting the default explicitly equals omitting it and does not invalidate cache.
- On Opus 5, "changing effort does not reliably shorten responses"; prompt for length instead. Same note for Fable 5.2: effort barely changes reply length.
- thinking.budget_tokens is legacy: extended thinking is deprecated on Opus 4.6 / Sonnet 4.6, and Claude 4.7+ returns 400 for thinking.type "enabled" (https://platform.claude.com/docs/en/build-with-claude/extended-thinking/migration.md). Do not build budget_tokens logic for current models.
- Thinking tokens are billed as output. Since May 27, 2026 usage.output_tokens_details.thinking_tokens reports them, and on streams it arrives on the final message_delta (https://claude.com/changelog/thinking-tokens-in-usage).
- Thinking counts toward max_tokens. Opus 5.6 guidance for agentic coding: max_tokens 128,000.

Cache interaction, https://platform.claude.com/docs/en/build-with-claude/prompt-caching

- Changing thinking configuration always invalidates message blocks.
- Changing top-level output_config.effort can invalidate message blocks, and on some models tool and system caches too.
- "On models that support per-message effort, an effort change carried in a role: system message inside messages leaves the cached prefix intact."

Per-message effort, https://platform.claude.com/docs/en/build-with-claude/effort-per-message.md

- Append {"role": "system", "content": [], "output_config": {"effort": "low"}} and send beta header mid-conversation-output-config-2026-07-01. Leave the top-level value unchanged.
- "Put the system message after everything you've already sent, and keep it in place on later requests." On preserved-thinking models, inserting earlier, moving or removing it invalidates later thinking blocks.
- "The new level starts at a user turn with new input ... A turn that holds only tool_result blocks doesn't count as new input." Directly after a user turn with new input, the reply to that turn uses the new level; after an assistant turn, it starts at the next user turn with new input.
- 400 if the beta header is missing, if the model does not support it (for example Fable 5), or if thinking is disabled (Opus 5, Haiku 5.5) or between_tools (Sonnet 5.5).
- Supported on the Claude API: Fable 5.2, Mythos 5.2, Fable 5.1, Mythos 5.1, Opus 5.6, Opus 5.5, Opus 5, Sonnet 5.6, Sonnet 5.5, Haiku 5.5.
- Claude Code already uses this on newer models: on Fable 5.1+, Opus 5.5+, Sonnet 5.5+, Haiku 5.5 with API key or subscription, an effort change keeps the cache by default (https://code.claude.com/docs/en/prompt-caching).

OpenAI, https://developers.openai.com/api/docs/guides/reasoning

- reasoning.effort: none, minimal, low, medium, high, xhigh, max depending on model. gpt-6.3-astra defaults to medium.
- Reasoning tokens "are billed as output tokens".
- max_output_tokens includes reasoning; hitting it returns status incomplete, possibly before any visible output, so you pay for reasoning without an answer.
- configuration_update item: "Add the update between responses while leaving the request-level reasoning.effort unchanged. This preserves the original prompt prefix for prompt caching." Example item: { type: "configuration_update", reasoning: { effort: "high" } }. Replay it in its original position, or preserve with previous_response_id. Supported on GPT-6 and later in standard single-agent mode.

Gemini, https://ai.google.dev/gemini-api/docs/thinking

- thinking_level: minimal, low, medium, high, xhigh depending on model. Defaults: neon, helium, hydrogen high; carbon medium.
- thinking_level is serialized first in the Gemini 4 prefix, so changing it busts the cache.
- max_output_tokens is "a hard cutoff enforced by the infrastructure"; if hit while reasoning the response is incomplete or empty "while still billing for any thinking tokens generated". Google says lower thinking_level instead of setting a small max_output_tokens.

### 4.2 Where a proxy can safely reduce output and thinking

Safe:

1. Per-lane ceilings fixed on the lane's first request. Side-lane caps already exist (Workload I, src/lane-caps.js). Extending them to more lane classes is fine only if the value is constant for the lane's life.
2. Measurement first. The dashboard already splits thinking / tool call / prose (A2) and tracks output waste (ET-Lite). Phase 3 should add usage.output_tokens_details.thinking_tokens so the split is exact instead of estimated, and show output share per lane. Without this, any effort policy is guesswork.
3. Per-user-turn effort lowering through per-message effort, only for clearly routine follow-up user turns (for example "commit this", "write the PR summary", "what does this error mean"), only on supported models, only when the client did not already send per-message effort, and only by appending after everything already sent. Because the client does not know about the inserted message, the proxy must re-insert the identical message at the identical position on every later request of that session, and must keep a bounded per-session record of inserted positions. If the session is resumed through a different path, or the record is lost, the prefix changes and preserved-thinking models can return 400. This is the main engineering risk.
4. OpenAI configuration_update for routine follow-ups, with the same replay requirement.

Not safe or low value:

- Lowering top-level effort mid-session on models without per-message effort: cache invalidation.
- Small max_tokens caps: thinking counts toward the limit, truncation bills the thinking anyway, and the client retries, which costs more. Use only generous runaway guards, and never below what the model needs to finish a tool call.
- Stop sequences: they cut visible text only after the model has decided what to say, can truncate code or JSON tool arguments, and do not reduce thinking.
- Terse-output instructions injected mid-session: anti-pattern 11.
- Changing thinking mode (disabling thinking): invalidates cache and returns 400 on several current models at higher effort.

Retry economics: if lowering effort causes one extra failed attempt that re-reads a 100k-token prefix and regenerates output, the retry can cost more than the saved thinking. Any effort policy must be opt-in, measured on the bench corpus, and paired with stall escalation (Workload E) so a struggling lane goes back up, not down.

Realistic size: in the Claude Code example, all output was 14% of spend. If thinking is half of output and a lower effort cuts thinking by a third on eligible turns, total savings are a few percent, not tens of percent. Effort control is worth doing where it is cache-safe, but it is not the biggest lever.

### 4.3 Fast-apply and diff-only edits

- Morph Apply: takes instruction, original code and an update snippet, returns the merged file, claims 10,500 tok/s and 98% accuracy (https://docs.morphllm.com/api-reference/endpoint/apply).
- Relace Instant Apply (relace-apply-3): the main model writes edits with "// ... rest of code ..." placeholders and a small model merges them; claims over 3x faster and cheaper than rewriting files (https://docs.relace.ai/docs/instant-apply/quickstart).
- Relace itself says this mattered when "cost was dominated by output tokens", and that today long conversations are input and cache-read dominated (https://relace.ai/blog/compact).

Verdict: apply models belong in the harness or an edit tool, because they change how the agent expresses edits and need the original file plus a merge step. A proxy that rewrites the model's tool calls into apply calls would alter tool_use content, break signatures and client-side edit validation, and change what the client stores in history. Out of scope for StingyRoute. Modern harnesses already prefer exact string-replace Edit tools, which keeps edit output small.

---

## 5. CLI, test-runner and repo-read output compression

### 5.1 What exists

RTK, https://github.com/rtk-ai/rtk (README on master)

- "up to 90% less command output" across 100+ commands, under 25 ms per command.
- Test runners (cargo test, npm test, pytest, go test): failures only with assertions, passing tests collapsed to a count. git status/diff/log compacted. ls/tree/grep/rg grouped. ruff/eslint/clippy grouped by rule and file.
- "Never blocks": if a filter fails, raw output is returned and the exit code is unchanged. "Never worse": never prints more than the command did. Cut output says where the full version is; rtk bypass runs unfiltered.
- Cache claim: "Does RTK break the prompt cache? No: output is filtered once, before it enters the conversation."
- Honest caveat from RTK itself: "a 90% cut in command output is not a 90% cut in cost", and token counts are estimated as bytes / 4.
- Built-in Read, Grep and Glob pass through untouched unless an RTK pipeline is enabled.
- Licensing note: the hook core and filters are Apache-2.0 in the oss edition; the pipeline engine and proxy daemon are BUSL-1.1. StingyRoute should reimplement filter ideas, not vendor BUSL code.

Claude Code hooks, https://code.claude.com/docs/en/hooks

- PostToolUse can return hookSpecificOutput.updatedToolOutput, which "replaces the tool's output with the provided value before it is sent to Claude". The value must match the tool's output shape. updatedMCPToolOutput is the MCP-only variant.
- Claude Code's cost docs recommend hooks that grep logs for errors, cutting "tens of thousands of tokens to hundreds" (https://code.claude.com/docs/en/costs).

### 5.2 Prefix-cache safety

- Filtering on arrival, before the tool result enters conversation history, is cache-safe: the filtered text is what the client stores and resends byte-identically on every later turn. Hook-time filtering (PostToolUse updatedToolOutput) and proxy filtering of the newest tool result in the arriving request both qualify, as long as the proxy produces the same bytes whenever the client resends that result.
- Filtering retroactively (rewriting an older tool result that was already sent in full) changes the prefix and forces a rewrite from that point. Do not.
- The proxy sees a tool result for the first time in the request that follows the tool call. If the proxy filters it then, it must remember the mapping and apply the identical replacement every time the client resends the original. That mapping must be deterministic and bounded, the same pattern Workload J line dedup uses.

### 5.3 Already built vs gap

Already built: trimNativeText (test logs, build/install noise, repetitive JSON), hook-time CLI filters for git, grep/rg, ls/tree/find, linters/typecheckers (F), unchanged re-read references (F), read_blob slicing (H), backward line dedup (J), DOM filtering (K), digests (G).

Gaps worth checking in the current code before building:

1. Test-runner output that arrives through the proxy rather than hooks, for runtimes or setups without hooks (Codex, OpenCode, Cline, Gemini CLI on API key). Failures-only plus counts, with the raw output spilled to blob:ID and a read_blob hint.
2. Package manager and build output not covered by trimNativeText (cargo build warnings, tsc watch, gradle, maven, dotnet).
3. Structured JSON tool results from MCP servers (large arrays of records): keep keys and failing records, spill the rest.
4. Symbol outlines for large source files read through built-in Read, only when the file is not about to be edited. Risky: Kompressor saw elided function bodies fetched back 57% of the time. Prefer line-range paging via read_blob over AST elision.

Expected size: if tool results are about half of context (CliffCompaction: 56%), and a filter removes half of the tool-result bytes on arrival, later cache reads of that content drop by about a quarter. In the Claude Code example cache reads were 51% of spend, so the ceiling is roughly 10% to 15% of spend for tool-heavy sessions, and near zero for sessions that mostly read small files. Real numbers must come from npm run bench.

Verdict: high feasibility, cache-safe when arrival-only, moderate savings, and it extends existing modules. Good Phase 3 candidate, but scope it to the gaps above.

---

## 6. Multi-turn trajectory and subagent architecture

### 6.1 Context rot

Chroma's context rot report evaluated 18 models and found performance degrades as input length grows even on simple tasks (https://research.trychroma.com/context-rot). So shorter context is not only cheaper; past some size it can be more accurate. That supports compaction for very long sessions, but not lossy compression of evidence.

### 6.2 Compaction timing and method

CliffCompaction (CMU and Bosch, arXiv 2609.26779, September 22, 2026), https://arxiv.org/html/2609.26779

- Claims up to 50% cost reduction under a bounded context while maintaining or improving performance on Terminal-Bench. On SWE-bench Verified it preserved full-context success with thresholds of 32K (GLM-5.1) and 16K (Kimi K2.6).
- Method: leave context untouched and let it grow; compact only when a budget is exhausted. Between compactions the prefix is unchanged, so the cache stays valid; the cache resets only at compaction points.
- Faithful compaction: only truncate or drop, never rephrase. Tool results over 500 characters are dropped, shorter ones kept. Tool calls reduced to a signature (name, path, key arguments). Thoughts truncated to 300 characters. System prompt, first user message and the K most recent turns kept in full.
- Never compact a compaction: the previous compacted block is discarded, and only the latest live session is compacted.
- It notes sliding windows "invalidate the prefix cache whenever the window advances", and that microcompaction's constant prefix edits cause repeated partial re-prefills.
- Caveats: evaluated mostly on Kimi and GLM models; the Claude Code result is GLM 5.3 Flash on Terminal-Bench 2.1 via an API proxy. Costs were recomputed with a "perfect-caching model", not provider bills. It reduces tool calls to generic signatures, which is lossy for exact edits.
- Anthropic-specific risk: dropping or truncating earlier thinking blocks or tool calls on preserved-thinking models can invalidate later thinking blocks and return 400. A proxy implementation for Claude must be validated against that.

Relace Compact (https://relace.ai/blog/compact): compact after idle gaps longer than 5 minutes, that is, when the cache is already cold, and reports 55% saved on one traced session. This matches the cold-boundary rule already used by StingyRoute (Workload K cold-boundary pruning, and the Wave 3 lower-priority cold-turn recompaction item).

Optimal threshold: there is no universal 60% to 70% number in the primary sources reviewed. CliffCompaction shows aggressive thresholds (16K to 45K) can work on open models, while Anthropic's clear_tool_uses default trigger is 100,000 tokens. For StingyRoute the safe rule is event-based, not percentage-based: compact or prune only at a cold boundary (cache expired, resume after a long idle, or the client is already compacting), never while warm.

Proxy-side history rewriting is dangerous for Claude Code because the client owns the transcript, resends it, and may compact it itself. If the proxy returns a different history than the client stores, the next request from the client carries the original, and the proxy must translate consistently. Treat proxy compaction as research, opt-in, cold-boundary only, and off for requests carrying safeguards or fallback_check.

### 6.3 Read-only subagent routing

Already built: Workload I offloads auxiliary and read-only explorer lanes to cheaper models for API-key traffic, pinned per lane, never forks, never safeguards. Workload E keeps user-turn affinity.

Phase 3 can only refine: use the Haiku 5.5 100k cliff check (3.3), and report per-lane cost so the user can see whether offload saved money after retries. Do not add per-turn routing.

### 6.4 Response caching

Exact or semantic response caching for agent turns is already an anti-pattern. The only defensible variant is exact-match caching of deterministic, stateless helper calls (for example identical title-generation requests), and even that saves little. Not recommended.

---

## 7. Snake oil and anti-patterns (what not to build)

1. LLMLingua-style perplexity compression. Microsoft's own FAQ says the compressed prompt "may often result in a form of expression that is difficult for humans to understand", and that it struggles at high compression ratios (https://github.com/microsoft/LLMLingua/blob/main/Transparency_FAQ.md). Dropping tokens changes bytes, so any compression that depends on the current turn or uses sampling breaks the prefix. Code, paths and identifiers have little redundancy. A December 2026 evidence-retention benchmark found that at matched savings the share of evidence kept "ran from none to all of it", and that a learned token pruner "kept few phrases verbatim" (https://arxiv.org/html/2612.22551v1). Do not build.
2. Mid-session summarization while the cache is warm. Summaries replace the history, so the next request shares no prefix and rewrites the cache. Claude Code documents that compaction invalidates the conversation layer (https://code.claude.com/docs/en/prompt-caching). Summaries can also add names the records never contained (same evidence-retention benchmark).
3. Aggressive model downgrading. A cheaper model that fails causes retries that re-read the whole prefix, and switching models always starts a fresh cache in Claude Code. Offload only whole lanes from their first request (already the Workload I rule).
4. Stripping thinking blocks. Invalidation table: dropped thinking blocks invalidate the messages cache from that block onward, and edited thinking can be rejected on preserved-thinking models.
5. Changing top-level effort or thinking_level mid-session. Anthropic: can invalidate message caches and more. Gemini: thinking_level is first in the prefix.
6. Semantic caching of agent turns. Stale tool calls.
7. Tool pruning or description edits mid-session. Invalidates the entire cache; tool search already defers MCP tools.
8. Small max_tokens or output caps to "save output". Truncated responses still bill thinking and trigger retries (OpenAI incomplete status, Gemini incomplete status).
9. Toggling fast mode or speed. Separate caches, 2x price.
10. Moving interactive turns to batch, flex or background tiers. Latency and semantics differ; Flex is being retired on new OpenAI models.
11. Proxy-injected terse prompts or output-style skills. Out of scope by user rule, and mid-session injection busts cache.
12. Claiming "90% token savings" from command-output filters as cost savings. RTK itself warns output reduction is not cost reduction.

---

## 8. Ranked candidate Phase 3 workloads

Ranking = real dollar savings x feasibility x differentiation. Percentages are estimates from the Section 1 breakdown and must be validated with npm run bench on real traces.

| Rank | Candidate | What to build | Expected savings (API traffic) | Cache safety | Overlap check |
| --- | --- | --- | --- | --- | --- |
| 1 | Idle-gap and TTL advisor plus cold-resume handling | Per lane, record idle gaps and cache misses from usage fields. Recommend or apply 5m vs 1h by the Section 3.1 table, only on writes after a cold start. On resume after expiry, show the rewrite cost and suggest client-side /compact before continuing (advisory). Add OpenAI 30m vs 12h advice (12h only for shared stable prefixes). | Avoiding one rewrite of a 200k-token Opus 5.6 prefix saves about 200k x (5.00 - 0.20) / 1M = $0.96. Sessions with several long breaks can save 10% to 30% of spend. | Safe if TTL is chosen at cold writes and never flips on warm hits | Extends Workload B (keep-warm, adaptive 1h TTL) and L (idle-gap wake detection). Must reuse them, not duplicate. |
| 2 | Arrival-side tool-result filters for the gaps | Failures-only test output, build and package-manager noise, structured MCP JSON results, proxy-side for clients without hooks, raw output spilled to blob with read_blob hint. Deterministic replay mapping. | 5% to 15% in tool-heavy sessions, near 0% in read-light sessions | Safe only on arrival, with identical bytes on resend | Extends A, F, H, J. Build only the gaps listed in 5.3. |
| 3 | Exact thinking-token accounting and output-share report | Read usage.output_tokens_details.thinking_tokens (stream: final message_delta), split per lane, flag lanes where output dominates, and show estimated savings from one effort step down. Advisory. | 0% directly; enables 4 and prevents bad caps | Safe (read-only) | Extends A2 dashboard split and ET-Lite output waste. |
| 4 | Cache-safe per-user-turn effort lowering | Opt-in. On supported Anthropic models, append a per-message effort system message (beta mid-conversation-output-config-2026-07-01) before routine follow-up user turns; on OpenAI GPT-6+, append configuration_update. Re-insert identically on every later request. Never touch top-level effort, never inside tool loops, never safeguards or fallback_check. | A few percent of total spend at most (output was about 14% in the example) | Safe only with exact replay; losing the insertion record risks cache miss or 400 | Side-lane caps (I) set effort per lane from the start; this is per user turn inside a lane. |
| 5 | MCP schema bloat diagnostics | Per-server schema token estimate, deferred vs upfront status, detection of tool-search fallback after 400/422, doctor warning. Advisory only. | Indirect; large only for users who disabled tool search or use clients without it | Safe (read-only) | Extends Phase 1 D and Turn-0 Prefix Tax view. |
| 6 | Offload guardrails | Do not offload to Haiku 5.5 when the lane prompt exceeds 100k tokens; report offload savings net of retries and stall escalations. | Prevents losses rather than adding savings | Safe | Extends I and E. Small. |
| 7 | Cold-boundary compaction study | Research spike only: can a proxy apply CliffCompaction-style drop-only compaction at cold boundaries for clients that do not compact themselves? Validate preserved-thinking behavior first. | Potentially large for very long sessions, unproven for Claude | Risky | Wave 3 listed cold-turn recompaction as lower priority. Keep behind a flag. |

Out of scope for Phase 3:

- Tool pruning, schema rewriting, or proxy-side tool search.
- Apply-model or diff rewriting of edits (harness or tool layer).
- Injecting context_management or compaction parameters for clients that do not handle the returned blocks.
- Batch, flex or background tiers for interactive turns.
- Any prompt compression, summarization of warm history, semantic caching, or output-style prompting.
- budget_tokens tuning for current Claude models (deprecated or rejected).

### 8.1 Implementation rules for all Phase 3 work

1. Change only the newest arriving content, or append after everything already sent. Never edit earlier messages, tools, system blocks, thinking blocks or images.
2. Anything the proxy changes must be reproduced byte-identically on every later request of the same session.
3. Requests carrying safeguards or fallback_check pass through unchanged.
4. Never strip anthropic-beta entries; new betas (mid-conversation-output-config-2026-07-01, compact-2026-09-04, context-management-2025-06-27) must be forwarded.
5. Opt-in for anything that changes what the model sees or how it reasons.
6. Bound every per-session map (insertion records, filter mappings).
7. Measure with npm run bench and report cache read, cache write, uncached input, thinking and visible output separately.

---

## 9. Source list

- https://platform.claude.com/docs/en/about-claude/pricing
- https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-use-with-prompt-caching
- https://platform.claude.com/docs/en/build-with-claude/context-editing
- https://platform.claude.com/docs/en/build-with-claude/compaction
- https://platform.claude.com/docs/en/build-with-claude/compaction-on-demand
- https://platform.claude.com/docs/en/build-with-claude/effort
- https://platform.claude.com/docs/en/build-with-claude/effort-per-message.md
- https://platform.claude.com/docs/en/build-with-claude/extended-thinking/migration.md
- https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling.md
- https://claude.com/changelog/thinking-tokens-in-usage
- https://code.claude.com/docs/en/prompt-caching
- https://code.claude.com/docs/en/costs
- https://code.claude.com/docs/en/mcp
- https://code.claude.com/docs/en/hooks
- https://developers.openai.com/api/docs/guides/tools-tool-search
- https://developers.openai.com/api/docs/guides/prompt-caching
- https://developers.openai.com/api/docs/pricing
- https://developers.openai.com/api/docs/guides/flex-processing
- https://developers.openai.com/api/docs/guides/compaction
- https://developers.openai.com/api/docs/guides/reasoning
- https://developers.openai.com/api/docs/guides/conversation-state
- https://github.com/openai/codex/pull/29486
- https://ai.google.dev/gemini-api/docs/caching
- https://ai.google.dev/gemini-api/docs/pricing
- https://ai.google.dev/gemini-api/docs/thinking
- https://github.com/rtk-ai/rtk
- https://docs.morphllm.com/api-reference/endpoint/apply
- https://docs.relace.ai/docs/instant-apply/quickstart
- https://relace.ai/blog/compact
- https://arxiv.org/html/2609.26779 (CliffCompaction)
- https://arxiv.org/html/2612.22551v1 (evidence-retention benchmark)
- https://research.trychroma.com/context-rot
- https://github.com/microsoft/LLMLingua/blob/main/Transparency_FAQ.md
