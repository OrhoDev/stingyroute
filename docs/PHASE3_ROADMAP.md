# StingyRoute Phase 3 Roadmap and Workload Spec

> Engineering spec for Phase 3. Phase 1 (PR #6) is on `main`. Phase 2 Waves 1 to 3 are integrated on the local branch `feat/phase-2-wave3` (`D:\stingyroute\sr-phase2-wave3`, HEAD `67f2671`). As of December 26, 2026, GitHub `main` is `a63b0bd` and no Phase 2 branch or PR #7 exists on GitHub, so Phase 2 is local only.
> Research behind this phase (copy both into `docs/` before starting, see Section 2):
> - `/workspace/stingyroute_phase3_cheapening_research.md` (infra cost research, ranked candidates in Section 8, traps in Section 7)
> - `/workspace/stingyroute_competitors_2026.md` (2026 competitor audit, launch gaps in Sections 4 and 6)
> Ready-to-paste launch commands and prompts: `STINGYROUTE_PHASE3_PROMPTS.md`.
> Scope rule: strictly infra. No prompt rewriting, no coding-style or terse-output skills, no injected instructions.

---

## 1. Why Phase 3 looks like this

The research recomputed the official Claude Code `/usage` example at list prices. In long cached sessions about 51% of spend is cache reads, about 34% is cache writes, about 14% is output, and under 1% is uncached input. So the money is in (a) not paying for cache rewrites after idle gaps, (b) shrinking tool results when they first arrive so every later cache read is smaller, and (c) measuring output and thinking exactly before changing anything about them.

The competitor audit says the engineering is solid but the public proof is not: the README still claims "46% fewer tokens / 48% lower cost" from a 6/6 DeepSeek eval, the Wave 3 bench figure (27.5% input cost savings over J off) is a fixture replay, the Shadow Bill falls back to a placeholder `$0.50 / $2.00 per 1M` baseline, the docs link `https://orhodev.github.io/stingyroute/` returns 404, and Headroom's proxy uses the same default port 8787.

Phase 3 therefore has three infra workloads that cut or explain cost, and one workload that makes the savings claims honest and the project ready to publish.

## 2. Before starting

1. Confirm the base. If PR #7 (Phase 2) is merged into `main` by the time you start, and `main` contains `feat/phase-2-wave3`, branch from `main`. Otherwise branch from `feat/phase-2-wave3`. Check with `git branch --contains feat/phase-2-wave3` and `git log --oneline -5 main`. Also check what local `main` (`a63b0bd`) contains before assuming it is Phase 2.
2. Confirm the Final Phase 2 Opus Audit has run on `feat/phase-2-wave3` and that `npm test` and `npm run bench` are green there. Phase 3 builds on that result.
3. Copy the two research docs into the repo's `docs/` folder on the base branch:
   - `docs/PHASE3_CHEAPENING_RESEARCH.md`
   - `docs/COMPETITORS_2026.md`
   Commit them on the base (or copy them into each worktree after creating it, since uncommitted files are not carried into new worktrees).
4. If the repositioned public README draft is available, copy it to `docs/README_PUBLIC_DRAFT.md` the same way. Workload P uses it if present.

## 3. Phase 3 workloads (4 parallel Sonnet worktrees, then 1 Opus audit)

All four branch from the same base and run in parallel:

- `D:\stingyroute\sr-wl-m` on `feat/wl-m-ttl-pricing`
- `D:\stingyroute\sr-wl-n` on `feat/wl-n-thinking-mcp`
- `D:\stingyroute\sr-wl-o` on `feat/wl-o-arrival-filters`
- `D:\stingyroute\sr-wl-p` on `feat/wl-p-launch-proof`

Integration branch: `D:\stingyroute\sr-phase3` on `feat/phase-3`.

### Workload M (`sr-wl-m`, `feat/wl-m-ttl-pricing`): Cache TTL Advisor, Cold Resume and Pricing Cliffs

Category: cache-write cost and pricing correctness. Research: cheapening doc Sections 1.1, 3.1, 3.3, 3.4, 8 (ranks 1 and 6). Competitor doc Section 4 item 2 and Section 6.2 item 3.

Builds on, does not replace: Workload B (`src/cache-keep-warm.js`, keep-warm and adaptive 1h TTL, both default off), Workload I (`src/aux-offload.js`), Workload E (`src/affinity.js`), Workload L idle-gap scheduled-wake detection, and `src/pricing.js`.

1. **Anthropic 1h vs 5m TTL advisor.** Per lane, record idle gaps between turns and cache misses from `usage.cache_creation.ephemeral_5m_input_tokens`, `usage.cache_creation.ephemeral_1h_input_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`. Classify the lane with the Section 3.1 table:
   - Turns always under 5 minutes apart: 5m.
   - Recurring gaps of 5 to 60 minutes on a human-in-the-loop main conversation: 1h on the stable prefix. If mixed TTLs are used, 1h markers must come before 5m markers, and the growing tail can stay 5m.
   - Gaps over 60 minutes: neither TTL helps. Recommend 5m and report the rewrite.
   - Subagent lanes: 5m unless the lane is observed pausing over 5 minutes.
   - Scheduled wakes: use the detected wake interval (at most 5 min: 5m; 5 to 60 min: 1h; over 60 min: 5m).
   Hard rule: a read of a 5m entry restarts its 5m lifetime even if that request sets `ttl: "1h"`. So the TTL is decided only on a write that creates or refreshes the entry after a cold start (first request of a lane, or the first request after the previous entry expired), and is then held for that lane until the next cold start. Never change markers on a warm hit expecting an upgrade. TTL marker changes affect billing, not content, but must be deterministic per lane.
   Audit the existing adaptive 1h TTL in `src/cache-keep-warm.js`: it promotes a lane after it sees an expiry and then keeps 1h "for the rest of this session". Keep that behavior only where the promotion lands on the cold write, and make sure the advisor and the existing promotion cannot fight each other (one owner of the markers per request). Default: advisory (report only). Applying TTLs is opt-in, and never overrides a TTL the client set explicitly to 1h, never touches requests carrying `safeguards` or `fallback_check`, and must keep forwarding the `anthropic-beta` entries that carry the 1h request through a gateway.
2. **Cold-resume report.** When a lane resumes after its cache expired, record the rewrite cost at real prices (write price minus read price, times rewritten tokens) and show an advisory note that the client can compact before continuing (for example Claude Code `/compact`). Advisory only. Do not inject `context_management` or `compaction`.
3. **OpenAI 30m vs 12h retention guard.** On the Responses API, `prompt_cache_options.ttl` `"12h"` costs 2.5x versus 1.25x for `"30m"`, and upgrading valid 30m coverage to 12h bills a new 12h write with no credit. Never upgrade per-session history to 12h. Only advise 12h for a stable prefix shared across sessions and reused across several gaps of 30 minutes to 12 hours. Never overwrite a client `prompt_cache_key`, and never change a TTL the client set. Advisory by default.
4. **Haiku 5.5 100k pricing cliff in offload selection.** Haiku 5.5 costs 5x more on every token class once the prompt passes 100,000 tokens (cache reads and writes count). When Workload I picks an offload target and the lane prompt is over 100k, price Haiku 5.5 at the over-100k tier and compare it with the other configured cheap targets instead of assuming Haiku is cheapest. The decision is made on the lane's first request and pinned for the lane, like the existing offload rule. Also report offload savings net of retries and stall escalations where those are already recorded.
5. **Real pricing tables instead of the Shadow Bill placeholder.** `src/pricing.js` `fallbackPrice()` and `src/config.js` default `shadowBillInputPer1M` / `shadowBillOutputPer1M` to `$0.50 / $2.00`. Extend the price table with separate 5m write, 1h write and cache read rates, the Haiku 5.5 over-100k tier, OpenAI 30m and 12h write rates and the OpenAI long-context tier above 272k input tokens, using the prices in cheapening doc Section 1.1 (dated December 26, 2026, with source URLs in code comments). Price the no-StingyRoute baseline ("shadow") for a known model from that model's real rates, split into uncached input, cache read, cache write and output. Keep the env overrides working as an explicit user override, and when a model is unknown, label the figure as an estimate at the fallback rate instead of presenting it as a real price. Savings shown anywhere must be net of `read_blob` retrieval tokens and keep-warm ping cost where those are recorded.

Acceptance: unit tests for each TTL rule including "warm hit never upgrades 5m to 1h", the Haiku cliff crossover, OpenAI 12h guard, and shadow pricing for known and unknown models. `npm test` and `npm run bench` green. Report the TTL advice distribution on the bench fixtures.

### Workload N (`sr-wl-n`, `feat/wl-n-thinking-mcp`): Exact Thinking Accounting, MCP Bloat Diagnostics and Per-Tool-Call Cost

Category: measurement and diagnostics, read-only. Research: cheapening doc Sections 2, 4.1, 4.2, 8 (ranks 3 and 5). Competitor doc Section 3.8 (cost-xray) and Section 4 item 7.

Builds on: A2 dashboard thinking / tool call / prose split, ET-Lite `src/output-waste.js`, Phase 1 D tool-search passthrough check, Turn-0 Prefix Tax view, `stingyroute doctor`.

1. **Exact thinking tokens.** Read `usage.output_tokens_details.thinking_tokens` from Anthropic responses. On streams it arrives on the final `message_delta` event, so parse that event without buffering or delaying the stream. Use it to replace the estimated thinking share in the existing output split, per lane and per session. Where the field is absent (older models, other providers), keep the existing estimate and mark it as estimated. OpenAI reasoning tokens and Gemini thought tokens can be shown the same way only if the provider reports them separately; otherwise label them unavailable. Advisory: flag lanes where output dominates spend, but do not change effort.
2. **MCP schema bloat diagnostics (advisory only).** Extend the Turn-0 Prefix Tax view and doctor: estimate schema tokens per MCP server or tool group, show whether each tool is deferred (`defer_loading`) or loaded upfront, count requests where `defer_loading` or `tool_reference` was present from the client but missing upstream, and flag sessions where a 400 or 422 was followed by the same session sending MCP tools without deferral (Claude Code v2.1.305+ retries without tool search after a gateway 400/422). Never remove, prune, reorder or edit tools or descriptions, and never add retrieval tools.
3. **Per-tool-call cost attribution.** Attribute each request's cost to the tool calls whose results arrived in it, using the provider usage split (uncached input, cache read, cache write, output) at real prices from `src/pricing.js`. Show the top tool calls and tool names by cost in stats and on the dashboard, plus the later cache-read cost of large results where it can be estimated, labeled as estimated. This closes the cost-xray gap. Read-only; bounded per-session storage.

Acceptance: tests for stream parsing of the final `message_delta`, missing-field fallback, deferred vs upfront detection, fallback-after-400 detection, and attribution totals that add up to the request cost. `npm test` and `npm run bench` green.

### Workload O (`sr-wl-o`, `feat/wl-o-arrival-filters`): Arrival-Side Test, Build and MCP Tool-Result Filters

Category: shrink tool results on arrival. Research: cheapening doc Section 5 (especially 5.2 and 5.3) and Section 8 rank 2.

1. **Audit first, zero duplication.** Before writing code, list what already filters tool output and where: `trimNativeText` in `src/optimizer.js` (test logs, build/install noise, repetitive JSON arrays), hook-time CLI filters in `src/cli-filters.js` (git, grep/rg, ls/tree/find, linters/typecheckers), unchanged re-read references (`src/reread.js`), backward-only line dedup (Workload J), DOM / accessibility filtering (Workload K), and blob spill plus `read_blob` (`src/blobs.js`, `src/blob-slice.js`). Write that inventory into the workload notes and only build the gaps.
2. **Gap filters, arrival side only, in the proxy** (so runtimes without hooks such as Codex, OpenCode, Cline and Gemini CLI on API keys benefit too):
   - Test runners: pytest, vitest, jest, cargo test, go test, npm test wrappers. Keep failures with their assertions and error lines, collapse passing tests to a count, keep the summary line.
   - Build and lint output not already covered: tsc (including watch), eslint output not caught by existing filters, webpack/vite build noise, cargo build warnings, gradle, maven, dotnet. Keep errors and warnings, collapse progress and success noise.
   - Package managers: npm, pnpm, yarn, pip, uv, cargo fetch. Collapse progress bars, download lists and funding notices; keep errors and the final summary.
   - Repetitive structured MCP JSON results: large arrays of records. Keep keys and records that signal errors or failures, spill the rest.
   Every filtered result keeps a spill marker in the existing format pointing at `blob:ID`, with the `read_blob` hint, so the agent can recover the raw output.
3. **Replay identical bytes.** The proxy first sees a tool result in the request after the tool call. Filter only that newest arriving result, store the mapping from the original content hash to the filtered bytes in a bounded per-session store, and apply the identical replacement every time the client resends the original. Never rewrite an older tool result that was already forwarded in full. Deterministic: same input, same output, no timestamps or randomness.
4. **Never filter:** requests carrying `safeguards` or `fallback_check`, diffs and patches, file reads (built-in Read results, source code), images and screenshots, results already filtered or spilled by an earlier stage, and anything under the minimum size where filtering saves nothing. Never use lossy caps that silently hide failures. If a filter throws or would produce more bytes than the input, forward the original.
5. **Opt-in switch**, default off, matching the other behavior-changing features, unless the audit shows the existing proxy trim already runs by default on the same path; in that case follow the existing default and document it.

Do not vendor RTK code (its pipeline engine and proxy daemon are BUSL-1.1). Reimplement filter ideas.

Acceptance: fixtures per filter family, a replay test that resends the same tool result across several turns and asserts byte-identical forwarded bodies, tests that diffs, file reads and safeguards requests pass unchanged, and a bench fixture showing the savings. `npm test` and `npm run bench` green.

### Workload P (`sr-wl-p`, `feat/wl-p-launch-proof`): Pre-Public Proof, Benchmarks and Launch Polish

Category: proof, packaging and launch readiness. Competitor doc Sections 4, 6.1, 6.2 and 6.3.

1. **Bench extension: comparison harness and cache-integrity verifier.** Extend `npm run bench` (keep existing fixtures and assertions):
   - A comparison mode that replays the same corpus through "client direct", "StingyRoute off for the feature" and "StingyRoute on", and reports uncached input, cache read, cache write, output and thinking tokens separately, priced at real list prices. If recorded provider usage or bill traces are supplied (`--trace <file>`), replay those and compare against the recorded billed usage; otherwise label the run "fixture replay, not a live bill".
   - Net savings: subtract `read_blob` retrieval tokens and keep-warm ping cost.
   - Cache-integrity verifier: for every fixture, compare the forwarded prefix turn by turn against the previous turn and count unexpected prefix changes (target 0), and report cache read and cache write tokens with and without StingyRoute.
   - Keep and extend the `safeguards` passthrough fixtures asserting byte-identical forwarding.
   - Print turns per fixture so extra turns are visible.
   Do not run paid live calls from the bench by default.
2. **README and docs link.** Replace README claims with honest ones: remove or relabel "46% fewer tokens / 48% lower cost", and label the 27.5% Wave 3 figure as fixture replay, input cost. If `docs/README_PUBLIC_DRAFT.md` exists, adopt it as `README.md` after checking it matches the code. Otherwise rewrite the README following competitor doc Section 6.1: BYOK and API keys first, local spend control, cache debugging, auto-mode safety and computer-use optimization; subscription passthrough only in an advanced section as optional, off by default, loopback only, forwarding your own login unchanged. Add "How we measure savings" and "Compatibility and safety" sections and a short terms note. Fix the broken `https://orhodev.github.io/stingyroute/` links in `README.md`: point to the local `docs/index.html` and `docs/docs.html` unless the site is confirmed published. Leave canonical and og URLs in `docs/` alone unless the site is confirmed unpublished, and list them in the report.
3. **Install story and port conflict.** Add a clean one-line install path that works without publishing anything new unless the package is already on npm (for example `npx github:OrhoDev/stingyroute` or a documented clone plus `node ./bin/stingyroute.js`), verified locally with `npm pack` and a dry run. Add a `stingyroute doctor` check for port 8787: if something else is listening, identify whether it answers like StingyRoute (`/health`), mention Headroom as a known user of 8787, and print how to pick another port. Do not kill other processes.
4. **Git-history secret scan checklist.** Run a read-only scan over all commits and branches reachable locally (`git rev-list --all`): API keys and tokens (Anthropic, OpenAI, OpenRouter, GitHub, Discord, Whop), `.env` files, private keys, personal Windows paths and usernames, and private prompts. Use `git grep` over history or gitleaks if installed; do not add dependencies. Write findings to `docs/PRE_PUBLIC_CHECKLIST.md` with commit ids and redacted matches. Do not rewrite history, delete files or change visibility; report what needs the user's decision.
5. **Pre-public checklist.** Put the competitor doc Section 6.3 checklist into `docs/PRE_PUBLIC_CHECKLIST.md` with each item marked done, not done, or needs user decision.

Acceptance: `npm run bench` prints the comparison table, prefix-change count and safeguards result. `npm test` green. No em dashes in docs.

### Final Phase 3 Opus Audit

Sequential, after M, N, O and P are merged into `feat/phase-3`. Full-repo audit of everything changed since the Phase 3 base, covering all four workloads, the invariants below, regression tests, `npm test` and `npm run bench`.

## 4. File-ownership matrix (keep parallel merges near zero)

Rule for everyone: put new logic in your own new modules. In shared files, add only the smallest call site, placed in a separate spot from the other workloads, and never reformat, reorder or rename existing code.

| File or area | Owner | Others may |
| --- | --- | --- |
| `src/ttl-advisor.js` (new), `src/cache-keep-warm.js`, `src/pricing.js`, `src/aux-offload.js`, `src/affinity.js` | M | N and P read prices through existing `priceFor` exports only; if a new price field is needed, N and P call M's exported helpers only after integration, and until then use existing exports |
| `src/thinking-usage.js` (new), `src/mcp-bloat.js` (new), `src/tool-cost.js` (new), `src/output-waste.js`, `src/dashboard.html` | N | M, O, P do not edit `src/dashboard.html`; they expose data in `/api/stats` and the Opus audit adds any missing dashboard panels |
| `src/arrival-filters.js` (new), `src/optimizer.js`, `src/cli-filters.js`, `src/reread.js`, `src/blobs.js`, `src/blob-slice.js` | O | others do not touch |
| `scripts/bench.js` and bench fixtures folder, `README.md`, `REFERENCE.md`, `docs/docs.html`, `docs/index.html`, `docs/install.txt`, `docs/PRE_PUBLIC_CHECKLIST.md` (new), `package.json`, `src/doctor.js`, `bin/stingyroute.js` | P | M, N, O add bench fixtures as separate files under `test/fixtures/phase3/<workload>/` and assert them in their own test files; P makes the bench pick up that folder if it exists |
| `src/passthrough-claude.js`, `src/passthrough-codex.js`, `src/passthrough-common.js`, `src/server.js`, `src/config.js`, `src/state.js` | shared, minimal call sites only | M: TTL decision on outbound Anthropic requests and shadow pricing. N: response usage capture (including stream `message_delta`) and stats fields. O: newest tool-result filtering on inbound requests. P: none expected beyond doctor wiring |
| `docs/ROADMAP_AND_WORKLOADS.md` | Opus audit | nobody else edits |
| `test/<workload>-*.test.js` | each workload, own files only | |

Config switches: each workload reads its own environment variables inside its own module, with defaults, instead of adding keys to `src/config.js`, unless the existing code requires config plumbing. If it does, append new keys at the end of the defaults object.

Expected merge order into `feat/phase-3`: P, M, N, O. P and M are least likely to overlap; O touches the request path last so its replay tests run against the merged filters.

## 5. Invariants for every Phase 3 workload

1. Change only the newest arriving content, or append after everything already sent. Never edit earlier messages, tools, system blocks, thinking blocks or images.
2. Anything the proxy changes must be reproduced byte-identically on every later request of the same session.
3. Requests carrying `safeguards` or `fallback_check` pass through unchanged and never reach a non-Claude, offloaded, deduplicated, filtered or different-provider path.
4. Never strip `anthropic-beta` entries. Forward new betas unchanged.
5. Opt-in, default off, for anything that changes what the model sees, how it reasons, or what TTL is billed, unless an existing default already covers the same path.
6. Never overwrite a client `prompt_cache_key` or `session_id`. Never move a warm session to another credential or provider. Never switch a lane's model mid-lane.
7. Per-client stop shaping stays as built in L: never return 529.
8. Bound every per-session or per-lane store (TTL history, filter mappings, attribution records).
9. Zero external runtime dependencies. Windows, macOS and Linux on Node 20, 22 and 24.
10. Zero auth-header or secret leaks in logs, stats, dashboard or bench output.
11. No em dashes anywhere.
12. Measure with `npm run bench` and report cache read, cache write, uncached input, thinking and visible output separately. Never present token reduction as cost reduction.

## 6. Not in Phase 3 (Deliberately Excluded)

From cheapening doc Sections 4.2, 4.3, 6, 7 and 8:

- **LLMLingua-style or perplexity prompt compression.** Changes bytes, breaks prefixes, drops evidence unpredictably, and code has little redundancy.
- **Warm-cache compaction or mid-session summarization.** Replaces history and forces a full rewrite. Compaction belongs at cold boundaries and in the client.
- **Cold-boundary proxy compaction study (research rank 7).** Unproven for Claude, risky with preserved thinking. Not in this phase.
- **Mid-session tool pruning, schema rewriting or proxy-side tool search.** Invalidates the whole cache, and clients already defer MCP tools. Phase 3 only diagnoses (Workload N).
- **Proxy-side diff or apply-model rewriting of edits.** Belongs in the harness or edit tool; would alter `tool_use` content and signatures.
- **Aggressive model downgrades or per-turn model switching.** Failed cheap attempts retry and re-read the whole prefix; switching starts a fresh cache.
- **Tight `max_tokens` or output caps.** Thinking counts toward the limit, truncated replies still bill thinking, and clients retry.
- **Semantic or exact response caching for agent turns.** Stale tool calls.
- **Stripping thinking blocks, changing top-level effort or `thinking_level`, toggling fast mode or speed.** Cache invalidation or 400s.
- **Per-message effort injection (Anthropic `mid-conversation-output-config-2026-07-01`, OpenAI `configuration_update`).** Deferred unless benchmarked. It saves a few percent at most, and the proxy would have to replay an inserted record identically forever; a lost record risks a cache miss or 400. Revisit only after Workload N shows which lanes burn thinking and a bench run shows a net win.
- **Injecting `context_management` or compaction for clients that do not handle the returned blocks.**
- **Batch, flex or background tiers for interactive turns.**
- **`budget_tokens` tuning.** Deprecated or rejected on current Claude models.
- **Symbol outlines or AST elision of large file reads.** Kompressor saw elided bodies fetched back 57% of the time.
- **Subscription-led marketing, fingerprint imitation or header spoofing.** Terms risk.
- **Rewriting git history to remove secrets without the user's decision.**

## 7. Honest expected impact

- M: avoiding one rewrite of a 200k-token Opus 5.6 prefix saves about $0.96. Sessions with several 5 to 60 minute breaks may save 10% to 30%. Sessions with no such gaps save nothing, and 1h writes cost 0.75x more per written token, so a wrong 1h choice loses money.
- O: 5% to 15% in tool-heavy sessions, near zero in read-light sessions.
- N: 0% direct savings. It makes later decisions measurable and closes the attribution gap.
- P: 0% direct savings. It decides whether anyone believes the numbers.

These are estimates from the research and must be validated with `npm run bench`.
